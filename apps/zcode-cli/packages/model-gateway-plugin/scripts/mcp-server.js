#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  GATEWAY_AUTO_MODEL_ID,
  GATEWAY_PROVIDER_ID,
  atomicWritePrivateJson,
  extractCandidateModels,
  isGatewayProviderRegistered,
  readProviderConfigDocument,
  removeGatewayProviderConfig,
  resolveProviderConfigPath,
  upsertGatewayProviderConfig,
} from "./config.js";
import { ModelRouter, normalizeStrategy } from "./router.js";
import { createGatewayServer } from "./server.js";

const SERVER_INFO = {
  name: "model-gateway",
  version: "0.1.0",
};

const PROTOCOL_VERSION = "2024-11-05";

const DEFAULT_SETTINGS = {
  strategy: "smart",
  port: 0,
  fastModel: "",
  balancedModel: "",
  strongModel: "",
  visionModel: "",
  cooldownSeconds: 60,
  autoRegisterProvider: true,
};

function parseBoolEnv(raw, fallback) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}

function parseIntInRange(raw, min, max, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  return Number.isInteger(num) && num >= min && num <= max ? num : fallback;
}

export function loadSettingsFromEnv(env = process.env) {
  return {
    strategy: normalizeStrategy(env.HCODE_GATEWAY_STRATEGY),
    port: parseIntInRange(env.HCODE_GATEWAY_PORT, 0, 65535, DEFAULT_SETTINGS.port),
    fastModel: (env.HCODE_GATEWAY_FAST_MODEL ?? "").trim(),
    balancedModel: (env.HCODE_GATEWAY_BALANCED_MODEL ?? "").trim(),
    strongModel: (env.HCODE_GATEWAY_STRONG_MODEL ?? "").trim(),
    visionModel: (env.HCODE_GATEWAY_VISION_MODEL ?? "").trim(),
    cooldownSeconds: parseIntInRange(
      env.HCODE_GATEWAY_COOLDOWN_SECONDS,
      5,
      3600,
      DEFAULT_SETTINGS.cooldownSeconds,
    ),
    autoRegisterProvider: parseBoolEnv(
      env.HCODE_GATEWAY_AUTO_REGISTER,
      DEFAULT_SETTINGS.autoRegisterProvider,
    ),
  };
}

export const MCP_TOOLS = [
  {
    name: "gateway_status",
    description:
      "Get Auto Model Gateway status, local loopback endpoint, hcode-gateway/auto registration status, active strategy, candidate models from provider_config.json, cooldowns, and recent routing history.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "gateway_set_strategy",
    description:
      "Update the automatic model selection strategy (smart, priority, or round-robin), optional per-tier model overrides (providerId/modelId or empty string to auto-detect), or failure cooldown seconds.",
    inputSchema: {
      type: "object",
      properties: {
        strategy: {
          type: "string",
          enum: ["smart", "priority", "round-robin"],
          description: "Model selection strategy.",
        },
        fastModel: {
          type: "string",
          description: "Override model (providerId/modelId) for fast tier, or '' to auto-detect.",
        },
        balancedModel: {
          type: "string",
          description: "Override model (providerId/modelId) for balanced tier, or '' to auto-detect.",
        },
        strongModel: {
          type: "string",
          description: "Override model (providerId/modelId) for strong/coding tier, or '' to auto-detect.",
        },
        visionModel: {
          type: "string",
          description: "Override model (providerId/modelId) for vision tier, or '' to auto-detect.",
        },
        cooldownSeconds: {
          type: "number",
          minimum: 5,
          maximum: 3600,
          description: "Temporary skip duration after upstream errors.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gateway_preview_route",
    description:
      "Dry-run auto model selection for a sample prompt (uses no tokens) and show the inferred tier, chosen model, and fallback order.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Sample user prompt to classify.",
        },
        hasImage: {
          type: "boolean",
          description: "Whether the prompt includes an image attachment.",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "gateway_sync_provider",
    description:
      "Register or refresh the virtual Auto Gateway provider (hcode-gateway / auto) in ~/.hcode/v2/provider_config.json.",
    inputSchema: {
      type: "object",
      properties: {
        setAsDefault: {
          type: "boolean",
          description: "If true, set hcode-gateway / auto as HCode's default model.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "gateway_remove_provider",
    description: "Remove the virtual hcode-gateway provider from ~/.hcode/v2/provider_config.json.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "gateway_clear_cooldowns",
    description: "Clear temporary failure cooldowns for all candidate models.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

export async function createGatewayController(options = {}) {
  const env = options.env ?? process.env;
  const dataPath = (options.dataPath ?? env.HCODE_GATEWAY_DATA ?? env.ZCODE_PLUGIN_DATA ?? "").trim();
  const overridesFile = dataPath ? join(dataPath, "runtime-settings.json") : "";
  const log = options.log ?? {
    info: (msg) => process.stderr.write(`[model-gateway] ${msg}\n`),
    warn: (msg) => process.stderr.write(`[model-gateway] WARN: ${msg}\n`),
    error: (msg) => process.stderr.write(`[model-gateway] ERROR: ${msg}\n`),
  };

  let settings = loadSettingsFromEnv(env);
  if (overridesFile) {
    try {
      const saved = JSON.parse(await readFile(overridesFile, "utf8"));
      if (saved && typeof saved === "object") {
        if (typeof saved.strategy === "string") settings.strategy = normalizeStrategy(saved.strategy);
        if (typeof saved.fastModel === "string") settings.fastModel = saved.fastModel.trim();
        if (typeof saved.balancedModel === "string") settings.balancedModel = saved.balancedModel.trim();
        if (typeof saved.strongModel === "string") settings.strongModel = saved.strongModel.trim();
        if (typeof saved.visionModel === "string") settings.visionModel = saved.visionModel.trim();
        if (typeof saved.cooldownSeconds === "number" && Number.isFinite(saved.cooldownSeconds)) {
          settings.cooldownSeconds = Math.max(5, Math.min(3600, Math.round(saved.cooldownSeconds)));
        }
      }
    } catch {
      // No saved overrides yet.
    }
  }

  const router = new ModelRouter({ maxHistory: 30 });

  const loadSnapshot = async () => {
    const providerConfigPath = await resolveProviderConfigPath({ dataPath, env });
    const doc = await readProviderConfigDocument(providerConfigPath);
    const candidates = doc ? extractCandidateModels(doc, { selfPort: gateway.port }) : [];
    const registration = doc
      ? isGatewayProviderRegistered(doc, gateway.baseUrl)
      : { registered: false, upToDate: false, isDefault: false };
    return { providerConfigPath, doc, candidates, registration };
  };

  const gateway = createGatewayServer({
    router,
    log,
    fetchImpl: options.fetchImpl,
    getSettings: () => settings,
    getCandidates: async () => (await loadSnapshot()).candidates,
    onDecision: (d) => {
      log.info(
        `routed ${d.requestedModel} tier=${d.tier} (${d.reason}) -> ${d.selectedKey} status=${d.status} latency=${d.latencyMs}ms attempts=${d.attempts}`,
      );
    },
  });

  const syncProvider = async (setAsDefault = false) => {
    if (!gateway.running) return { synced: false, reason: "gateway_stopped" };
    const providerConfigPath = await resolveProviderConfigPath({ dataPath, env });
    await upsertGatewayProviderConfig(providerConfigPath, {
      baseUrl: gateway.baseUrl,
      apiKey: gateway.token,
      setAsDefault,
    });
    const snap = await loadSnapshot();
    return {
      synced: true,
      providerId: GATEWAY_PROVIDER_ID,
      modelId: GATEWAY_AUTO_MODEL_ID,
      providerConfigPath: snap.providerConfigPath,
      baseUrl: gateway.baseUrl,
      registration: snap.registration,
    };
  };

  await gateway.start(settings.port);
  log.info(`listening on ${gateway.baseUrl}`);

  if (settings.autoRegisterProvider) {
    try {
      const synced = await syncProvider(false);
      log.info(
        `registered ${GATEWAY_PROVIDER_ID}/${GATEWAY_AUTO_MODEL_ID} in ${synced.providerConfigPath}`,
      );
    } catch (error) {
      log.warn(`failed to auto-register gateway provider: ${error?.message ?? error}`);
    }
  }

  async function callTool(name, args = {}) {
    switch (name) {
      case "gateway_status": {
        const snap = await loadSnapshot();
        return {
          running: gateway.running,
          baseUrl: gateway.baseUrl,
          port: gateway.port,
          providerId: GATEWAY_PROVIDER_ID,
          modelId: GATEWAY_AUTO_MODEL_ID,
          providerConfigPath: snap.providerConfigPath,
          registration: snap.registration,
          settings,
          candidates: router.describeCandidates(snap.candidates),
          lastSelection: router.getLastSelection(),
          history: router.getHistory(),
        };
      }
      case "gateway_set_strategy": {
        const patch = {};
        if (typeof args.strategy === "string") patch.strategy = normalizeStrategy(args.strategy);
        if (typeof args.fastModel === "string") patch.fastModel = args.fastModel.trim();
        if (typeof args.balancedModel === "string") patch.balancedModel = args.balancedModel.trim();
        if (typeof args.strongModel === "string") patch.strongModel = args.strongModel.trim();
        if (typeof args.visionModel === "string") patch.visionModel = args.visionModel.trim();
        if (typeof args.cooldownSeconds === "number" && Number.isFinite(args.cooldownSeconds)) {
          patch.cooldownSeconds = Math.max(5, Math.min(3600, Math.round(args.cooldownSeconds)));
        }
        settings = { ...settings, ...patch };
        if (overridesFile && Object.keys(patch).length > 0) {
          await atomicWritePrivateJson(overridesFile, {
            strategy: settings.strategy,
            fastModel: settings.fastModel,
            balancedModel: settings.balancedModel,
            strongModel: settings.strongModel,
            visionModel: settings.visionModel,
            cooldownSeconds: settings.cooldownSeconds,
          }).catch((err) => log.warn(`could not persist runtime-settings.json: ${err?.message ?? err}`));
        }
        return { ok: true, settings };
      }
      case "gateway_preview_route": {
        const text = typeof args.prompt === "string" ? args.prompt : "";
        const content = args.hasImage
          ? [
              { type: "text", text },
              { type: "image_url", image_url: { url: "https://example.invalid/preview.png" } },
            ]
          : text;
        const snap = await loadSnapshot();
        const plan = router.plan(
          snap.candidates,
          { model: GATEWAY_AUTO_MODEL_ID, messages: [{ role: "user", content }] },
          settings,
          { dryRun: true },
        );
        return {
          strategy: plan.strategy,
          tier: plan.classification.tier,
          reason: plan.classification.reason,
          selected: plan.ordered[0]
            ? {
                key: plan.ordered[0].key,
                providerName: plan.ordered[0].providerName,
                modelId: plan.ordered[0].modelId,
                apiType: plan.ordered[0].apiType,
              }
            : null,
          fallbackOrder: plan.ordered.slice(1, 5).map((item) => item.key),
        };
      }
      case "gateway_sync_provider":
        return syncProvider(args.setAsDefault === true);
      case "gateway_remove_provider": {
        const providerConfigPath = await resolveProviderConfigPath({ dataPath, env });
        const removed = await removeGatewayProviderConfig(providerConfigPath);
        return { removed, providerConfigPath };
      }
      case "gateway_clear_cooldowns":
        router.clearCooldowns();
        return { ok: true };
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
    }
  }

  return {
    gateway,
    router,
    callTool,
    stop: async () => {
      await gateway.stop();
      log.info("stopped");
    },
  };
}

async function runStdioMcpServer() {
  const controller = await createGatewayController();

  const writeMessage = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await controller.stop().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const { id, method, params } = message;
    const isNotification = id === undefined;

    void (async () => {
      try {
        if (method === "initialize") {
          const clientVersion =
            typeof params?.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
          writeMessage({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: clientVersion,
              capabilities: { tools: {} },
              serverInfo: SERVER_INFO,
            },
          });
          return;
        }
        if (method === "notifications/initialized" || method === "notifications/cancelled") {
          return;
        }
        if (method === "ping") {
          if (!isNotification) writeMessage({ jsonrpc: "2.0", id, result: {} });
          return;
        }
        if (method === "tools/list") {
          writeMessage({
            jsonrpc: "2.0",
            id,
            result: { tools: MCP_TOOLS },
          });
          return;
        }
        if (method === "tools/call") {
          const toolName = params?.name;
          const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
          const payload = await controller.callTool(toolName, toolArgs);
          writeMessage({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          });
          return;
        }
        if (!isNotification) {
          writeMessage({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
        }
      } catch (error) {
        if (!isNotification) {
          writeMessage({
            jsonrpc: "2.0",
            id,
            error: {
              code: typeof error?.code === "number" ? error.code : -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    })();
  });

  rl.on("close", () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runStdioMcpServer().catch((error) => {
    process.stderr.write(`[model-gateway] fatal: ${error?.stack ?? error}\n`);
    process.exit(1);
  });
}
