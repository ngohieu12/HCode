import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GATEWAY_AUTO_MODEL_ID } from "./config.js";
import {
  anthropicToOpenAiChatResponse,
  buildUpstreamRequest,
  pipeAnthropicSseToOpenAiChat,
  pipeResponsesSseToOpenAiChat,
  responsesToOpenAiChatResponse,
} from "./protocol.js";

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const RETRYABLE_STATUS_CODES = new Set([401, 402, 403, 404, 408, 429, 500, 502, 503, 504, 529]);

function safeTokenEquals(provided, expected) {
  if (typeof provided !== "string" || !provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readAuthToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match) return match[1].trim();
  }
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
  return "";
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body exceeds 50 MB limit"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error("Invalid JSON request body"), { statusCode: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function resolveIncomingApiType(pathname) {
  const normalized = pathname.replace(/\/+$/, "");
  if (normalized === "/v1/chat/completions" || normalized === "/chat/completions") {
    return "openai-chat-completions";
  }
  if (normalized === "/v1/responses" || normalized === "/responses") {
    return "openai-responses";
  }
  if (normalized === "/v1/messages" || normalized === "/messages") {
    return "anthropic-messages";
  }
  return null;
}

export function createGatewayServer(deps) {
  const token = deps.token || `hcgw-${randomBytes(24).toString("hex")}`;
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  let server = null;
  let boundPort = 0;

  async function handleModelRequest(req, res, incomingApiType) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, error.statusCode ?? 400, {
        error: { message: error.message || "Bad request", type: "invalid_request_error" },
      });
      return;
    }

    const candidates = await deps.getCandidates();
    const settings = deps.getSettings();
    const plan = deps.router.plan(candidates, body, settings);

    if (plan.ordered.length === 0) {
      sendJson(res, 503, {
        error: {
          message:
            "HCode Auto Gateway: no enabled custom provider/model found in provider_config.json. Add at least one provider with an API key and model first.",
          type: "service_unavailable",
          code: "no_candidate_models",
        },
      });
      return;
    }

    const startedAt = Date.now();
    const clientAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) clientAbort.abort();
    };
    req.on("close", onClose);

    const attempts = [];
    let lastErrorStatus = 502;
    let lastErrorText = "All candidate models failed";
    let lastErrorContentType = "application/json; charset=utf-8";

    try {
      for (const candidate of plan.ordered) {
        if (clientAbort.signal.aborted) break;

        const upstreamReq = buildUpstreamRequest(incomingApiType, body, candidate);
        if (!upstreamReq) {
          attempts.push({ model: candidate.key, status: 0, error: "incompatible_protocol" });
          continue;
        }

        let upstreamRes;
        try {
          upstreamRes = await fetchImpl(upstreamReq.url, {
            method: "POST",
            headers: upstreamReq.headers,
            body: JSON.stringify(upstreamReq.body),
            signal: clientAbort.signal,
          });
        } catch (error) {
          if (clientAbort.signal.aborted) break;
          const message = error instanceof Error ? error.message : String(error);
          attempts.push({ model: candidate.key, status: 0, error: message });
          deps.router.markFailure(candidate.key, settings.cooldownSeconds, message);
          lastErrorStatus = 502;
          lastErrorText = JSON.stringify({
            error: {
              message: `Upstream request to ${candidate.key} failed: ${message}`,
              type: "upstream_network_error",
            },
          });
          lastErrorContentType = "application/json; charset=utf-8";
          deps.log?.warn?.(`failover ${candidate.key}: network error (${message})`);
          continue;
        }

        if (!upstreamRes.ok) {
          const errorBody = await upstreamRes.text().catch(() => "");
          attempts.push({
            model: candidate.key,
            status: upstreamRes.status,
            error: errorBody.slice(0, 200),
          });
          lastErrorStatus = upstreamRes.status;
          lastErrorText =
            errorBody || JSON.stringify({ error: { message: `HTTP ${upstreamRes.status}` } });
          lastErrorContentType =
            upstreamRes.headers.get("content-type") || "application/json; charset=utf-8";

          if (RETRYABLE_STATUS_CODES.has(upstreamRes.status) && plan.ordered.length > attempts.length) {
            deps.router.markFailure(
              candidate.key,
              settings.cooldownSeconds,
              `HTTP ${upstreamRes.status}`,
            );
            deps.log?.warn?.(`failover ${candidate.key}: HTTP ${upstreamRes.status}`);
            continue;
          }

          const decision = {
            id: `${startedAt}-${attempts.length}`,
            timestamp: Date.now(),
            requestedModel: plan.requestedModel,
            strategy: plan.strategy,
            tier: plan.classification.tier,
            reason: plan.classification.reason,
            selectedKey: candidate.key,
            providerId: candidate.providerId,
            providerName: candidate.providerName,
            modelId: candidate.modelId,
            status: upstreamRes.status,
            latencyMs: Date.now() - startedAt,
            attempts: attempts.length,
            ok: false,
          };
          deps.router.recordDecision(decision);
          deps.onDecision?.(decision);
          res.writeHead(upstreamRes.status, {
            "content-type": lastErrorContentType,
            "x-hcode-gateway-provider": candidate.providerId,
            "x-hcode-gateway-model": candidate.modelId,
            "x-hcode-gateway-tier": plan.classification.tier,
            "x-hcode-gateway-strategy": plan.strategy,
            "x-hcode-gateway-attempts": String(attempts.length),
          });
          res.end(lastErrorText);
          return;
        }

        deps.router.markSuccess(candidate.key);
        attempts.push({ model: candidate.key, status: upstreamRes.status });

        const decision = {
          id: `${startedAt}-${attempts.length}`,
          timestamp: Date.now(),
          requestedModel: plan.requestedModel,
          strategy: plan.strategy,
          tier: plan.classification.tier,
          reason: plan.classification.reason,
          selectedKey: candidate.key,
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          modelId: candidate.modelId,
          status: upstreamRes.status,
          latencyMs: Date.now() - startedAt,
          attempts: attempts.length,
          ok: true,
        };
        deps.router.recordDecision(decision);
        deps.onDecision?.(decision);

        const gatewayHeaders = {
          "x-hcode-gateway-provider": candidate.providerId,
          "x-hcode-gateway-model": candidate.modelId,
          "x-hcode-gateway-tier": plan.classification.tier,
          "x-hcode-gateway-strategy": plan.strategy,
          "x-hcode-gateway-attempts": String(attempts.length),
        };

        const isStreaming =
          body?.stream === true ||
          (upstreamRes.headers.get("content-type") ?? "").includes("text/event-stream");

        if (upstreamReq.mode === "passthrough") {
          const contentType =
            upstreamRes.headers.get("content-type") ||
            (isStreaming ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8");
          res.writeHead(upstreamRes.status, {
            "content-type": contentType,
            ...(isStreaming ? { "cache-control": "no-cache", connection: "keep-alive" } : {}),
            ...gatewayHeaders,
          });
          if (upstreamRes.body) {
            await pipeline(Readable.fromWeb(upstreamRes.body), res).catch(() => undefined);
          } else {
            res.end();
          }
          return;
        }

        if (isStreaming && upstreamRes.body) {
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...gatewayHeaders,
          });
          if (upstreamReq.mode === "anthropic-to-openai-chat") {
            await pipeAnthropicSseToOpenAiChat(upstreamRes.body, res, candidate.modelId);
          } else {
            await pipeResponsesSseToOpenAiChat(upstreamRes.body, res, candidate.modelId);
          }
          return;
        }

        const upstreamJson = await upstreamRes.json();
        const converted =
          upstreamReq.mode === "anthropic-to-openai-chat"
            ? anthropicToOpenAiChatResponse(upstreamJson, candidate.modelId)
            : responsesToOpenAiChatResponse(upstreamJson, candidate.modelId);
        sendJson(res, 200, converted, gatewayHeaders);
        return;
      }

      if (!clientAbort.signal.aborted && !res.headersSent) {
        const decision = {
          id: `${startedAt}-${attempts.length}`,
          timestamp: Date.now(),
          requestedModel: plan.requestedModel,
          strategy: plan.strategy,
          tier: plan.classification.tier,
          reason: plan.classification.reason,
          selectedKey: attempts[attempts.length - 1]?.model ?? "none",
          providerId: "none",
          providerName: "none",
          modelId: "none",
          status: lastErrorStatus,
          latencyMs: Date.now() - startedAt,
          attempts: attempts.length,
          ok: false,
        };
        deps.router.recordDecision(decision);
        deps.onDecision?.(decision);
        res.writeHead(lastErrorStatus, {
          "content-type": lastErrorContentType,
          "x-hcode-gateway-tier": plan.classification.tier,
          "x-hcode-gateway-strategy": plan.strategy,
          "x-hcode-gateway-attempts": String(attempts.length),
        });
        res.end(lastErrorText);
      }
    } finally {
      req.off("close", onClose);
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && url.pathname === "/health") {
      const candidates = await deps.getCandidates();
      sendJson(res, 200, {
        ok: true,
        port: boundPort,
        candidates: candidates.length,
        strategy: deps.getSettings().strategy,
      });
      return;
    }

    if (!safeTokenEquals(readAuthToken(req), token)) {
      sendJson(res, 401, {
        error: { message: "Unauthorized local gateway token", type: "authentication_error" },
      });
      return;
    }

    if (method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
      const candidates = await deps.getCandidates();
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: "list",
        data: [
          { id: GATEWAY_AUTO_MODEL_ID, object: "model", created, owned_by: "hcode-gateway" },
          ...candidates.map((c) => ({
            id: c.key,
            object: "model",
            created,
            owned_by: c.providerId,
          })),
        ],
      });
      return;
    }

    if (method === "POST") {
      const apiType = resolveIncomingApiType(url.pathname);
      if (apiType) {
        await handleModelRequest(req, res, apiType);
        return;
      }
    }

    sendJson(res, 404, {
      error: { message: `Unsupported route: ${method} ${url.pathname}`, type: "not_found_error" },
    });
  }

  return {
    get token() {
      return token;
    },
    get port() {
      return boundPort;
    },
    get baseUrl() {
      return boundPort ? `http://127.0.0.1:${boundPort}/v1` : "";
    },
    get running() {
      return server !== null && boundPort > 0;
    },
    async start(preferredPort = 0) {
      if (server) return boundPort;
      const requested =
        Number.isInteger(preferredPort) && preferredPort >= 0 && preferredPort <= 65535
          ? preferredPort
          : 0;
      const instance = createServer((req, res) => {
        void handleRequest(req, res).catch((error) => {
          deps.log?.error?.(`unhandled gateway error: ${error?.message ?? error}`);
          sendJson(res, 500, { error: { message: "Internal gateway error" } });
        });
      });

      const listenOn = (port) =>
        new Promise((resolve, reject) => {
          const onError = (err) => {
            instance.off("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            instance.off("error", onError);
            const addr = instance.address();
            resolve(typeof addr === "object" && addr ? addr.port : port);
          };
          instance.once("error", onError);
          instance.once("listening", onListening);
          instance.listen(port, "127.0.0.1");
        });

      try {
        boundPort = await listenOn(requested);
      } catch (error) {
        if (requested !== 0 && error && error.code === "EADDRINUSE") {
          deps.log?.warn?.(`port ${requested} is busy; falling back to an ephemeral port`);
          boundPort = await listenOn(0);
        } else {
          throw error;
        }
      }

      server = instance;
      return boundPort;
    },
    async stop() {
      if (!server) return;
      const closing = server;
      server = null;
      boundPort = 0;
      await new Promise((resolve) => {
        closing.close(() => resolve());
        if (typeof closing.closeAllConnections === "function") {
          closing.closeAllConnections();
        }
      });
    },
  };
}
