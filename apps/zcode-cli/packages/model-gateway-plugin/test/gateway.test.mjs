import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  GATEWAY_AUTO_MODEL_ID,
  GATEWAY_PROVIDER_ID,
  extractCandidateModels,
  isGatewayProviderRegistered,
  readProviderConfigDocument,
  removeGatewayProviderConfig,
  resolveProviderConfigPath,
  upsertGatewayProviderConfig,
} from "../scripts/config.js";
import {
  anthropicToOpenAiChatResponse,
  openAiChatToAnthropicRequest,
  openAiChatToResponsesRequest,
  responsesToOpenAiChatResponse,
} from "../scripts/protocol.js";
import {
  ModelRouter,
  classifyRequest,
  inferModelSupportsVision,
  inferModelTier,
} from "../scripts/router.js";
import { createGatewayServer } from "../scripts/server.js";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const MCP_SERVER_PATH = resolve(__dirname, "..", "scripts", "mcp-server.js");

async function startMockServer(handler) {
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const json = raw.trim() ? JSON.parse(raw) : null;
    await handler(req, res, json);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () =>
      new Promise((r) => {
        srv.close(() => r());
        srv.closeAllConnections?.();
      }),
  };
}

describe("config.js", () => {
  it("resolves provider_config.json from plugin dataPath and setting.json fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hcode-gw-cfg-"));
    try {
      const hcodeRoot = join(dir, "custom", ".hcode");
      const v2Dir = join(hcodeRoot, "v2");
      const pluginData = join(hcodeRoot, "cli", "plugins", "data", "model-gateway");
      await mkdir(v2Dir, { recursive: true });
      await mkdir(pluginData, { recursive: true });

      const fromDataPath = await resolveProviderConfigPath({ dataPath: pluginData, env: {} });
      assert.equal(fromDataPath, join(v2Dir, "provider_config.json"));

      const home = join(dir, "home");
      await mkdir(join(home, ".hcode", "v2"), { recursive: true });
      await writeFile(
        join(home, ".hcode", "v2", "setting.json"),
        JSON.stringify({ dataBaseDir: join(dir, "redirected") }),
      );
      const fromSetting = await resolveProviderConfigPath({ homeDir: home, env: {} });
      assert.equal(fromSetting, join(dir, "redirected", ".hcode", "v2", "provider_config.json"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("upserts, preserves user providers, filters self-loop, and removes hcode-gateway cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hcode-gw-upsert-"));
    const file = join(dir, "provider_config.json");
    try {
      const seed = {
        schemaVersion: 1,
        config: {
          providerOrder: ["p-anthropic", "p-openai"],
          providerConfigRules: {
            providerRules: [
              {
                providerId: "p-openai",
                providerName: "My OpenAI",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key", apiKey: "sk-openai" },
                  api: { type: "openai-chat-completions", baseUrl: "https://api.openai.com/v1/" },
                  personalModelIds: ["gpt-4o-mini", "gpt-5", "disabled-model"],
                  modelOrder: ["gpt-5", "gpt-4o-mini"],
                  visibility: "visible",
                },
              },
              {
                providerId: "p-anthropic",
                providerName: "My Anthropic",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key", apiKey: "sk-ant" },
                  api: { type: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
                  personalModelIds: ["claude-sonnet-4-5"],
                  modelOrder: ["claude-sonnet-4-5"],
                  visibility: "visible",
                },
              },
              {
                providerId: "p-self-loop",
                enabled: true,
                config: {
                  access: { type: "api-key", apiKey: "sk-loop" },
                  api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:43210/v1" },
                  personalModelIds: ["loop-model"],
                  modelOrder: ["loop-model"],
                  visibility: "visible",
                },
              },
              {
                providerId: "p-disabled",
                enabled: false,
                config: {
                  access: { type: "api-key", apiKey: "sk-off" },
                  api: { type: "openai-chat-completions", baseUrl: "https://example.com/v1" },
                  personalModelIds: ["off-model"],
                  modelOrder: ["off-model"],
                  visibility: "visible",
                },
              },
            ],
          },
          modelConfigRules: {
            providerModelRules: [
              {
                providerId: "p-openai",
                modelId: "disabled-model",
                config: { enabled: false },
              },
            ],
            manualProviderModelRules: [],
          },
        },
      };
      await writeFile(file, JSON.stringify(seed, null, 2));

      await upsertGatewayProviderConfig(file, {
        baseUrl: "http://127.0.0.1:43210/v1",
        apiKey: "hcgw-secret",
        setAsDefault: true,
      });

      const fileStat = await stat(file);
      assert.equal(fileStat.mode & 0o077, 0, "provider_config.json should be mode 0600");

      const updated = await readProviderConfigDocument(file);
      assert.ok(updated);
      assert.deepEqual(isGatewayProviderRegistered(updated, "http://127.0.0.1:43210/v1"), {
        registered: true,
        enabled: true,
        upToDate: true,
        isDefault: true,
      });

      const candidates = extractCandidateModels(updated, { selfPort: 43210 });
      assert.deepEqual(
        candidates.map((c) => c.key),
        ["p-anthropic/claude-sonnet-4-5", "p-openai/gpt-5", "p-openai/gpt-4o-mini"],
      );

      assert.equal(await removeGatewayProviderConfig(file), true);
      const afterRemove = await readProviderConfigDocument(file);
      assert.equal(isGatewayProviderRegistered(afterRemove).registered, false);
      assert.equal(afterRemove.config.defaultModelSelection, undefined);
      assert.equal(
        afterRemove.config.providerConfigRules.providerRules.some(
          (r) => r.providerId === "p-openai",
        ),
        true,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("router.js", () => {
  it("classifies model tiers with fast taking precedence over strong prefixes", () => {
    assert.equal(inferModelTier("gpt-5-mini"), "fast");
    assert.equal(inferModelTier("o4-mini"), "fast");
    assert.equal(inferModelTier("gemini-2.5-flash"), "fast");
    assert.equal(inferModelTier("claude-haiku-4-5"), "fast");
    assert.equal(inferModelTier("gpt-5"), "strong");
    assert.equal(inferModelTier("claude-opus-4-1"), "strong");
    assert.equal(inferModelTier("deepseek-r1"), "strong");
    assert.equal(inferModelTier("gpt-4o"), "balanced");
    assert.equal(inferModelSupportsVision("gpt-4o-mini"), true);
    assert.equal(inferModelSupportsVision("deepseek-r1"), false);
  });

  it("classifies vi-VN and en-US prompts into fast / balanced / strong / vision", () => {
    assert.equal(
      classifyRequest({ messages: [{ role: "user", content: "Xin chào!" }] }).tier,
      "fast",
    );
    assert.equal(
      classifyRequest({
        messages: [{ role: "user", content: "Hãy tái cấu trúc auth middleware và gỡ lỗi deadlock" }],
      }).tier,
      "strong",
    );
    assert.equal(
      classifyRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is in this screenshot?" },
              { type: "image_url", image_url: { url: "https://example.com/a.png" } },
            ],
          },
        ],
      }).tier,
      "vision",
    );
    assert.equal(
      classifyRequest({
        reasoning_effort: "high",
        messages: [{ role: "user", content: "Compare two options" }],
      }).tier,
      "strong",
    );
  });

  it("supports smart (with tier overrides), priority, round-robin, and cooldown ordering", () => {
    const router = new ModelRouter();
    const candidates = [
      { key: "p1/gpt-4o-mini", providerId: "p1", providerName: "P1", modelId: "gpt-4o-mini", apiType: "openai-chat-completions", baseUrl: "https://a" },
      { key: "p1/gpt-4o", providerId: "p1", providerName: "P1", modelId: "gpt-4o", apiType: "openai-chat-completions", baseUrl: "https://a" },
      { key: "p2/claude-opus-4-1", providerId: "p2", providerName: "P2", modelId: "claude-opus-4-1", apiType: "anthropic-messages", baseUrl: "https://b" },
    ];

    const strongPlan = router.plan(
      candidates,
      { model: "auto", messages: [{ role: "user", content: "Debug this TypeScript stack trace:\n```ts\nthrow new Error()\n```" }] },
      { strategy: "smart" },
    );
    assert.equal(strongPlan.ordered[0].key, "p2/claude-opus-4-1");

    const overridePlan = router.plan(
      candidates,
      { model: "auto", messages: [{ role: "user", content: "Debug stack trace" }] },
      { strategy: "smart", strongModel: "p1/gpt-4o" },
    );
    assert.equal(overridePlan.ordered[0].key, "p1/gpt-4o");

    const prioPlan = router.plan(
      candidates,
      { model: "auto", messages: [{ role: "user", content: "Debug stack trace" }] },
      { strategy: "priority" },
    );
    assert.equal(prioPlan.ordered[0].key, "p1/gpt-4o-mini");

    const rr1 = router.plan(candidates, { model: "auto", messages: [] }, { strategy: "round-robin" });
    const rr2 = router.plan(candidates, { model: "auto", messages: [] }, { strategy: "round-robin" });
    const rr3 = router.plan(candidates, { model: "auto", messages: [] }, { strategy: "round-robin" });
    assert.deepEqual(
      [rr1.ordered[0].key, rr2.ordered[0].key, rr3.ordered[0].key],
      ["p1/gpt-4o-mini", "p1/gpt-4o", "p2/claude-opus-4-1"],
    );

    const now = 10_000;
    router.markFailure("p2/claude-opus-4-1", 60, "HTTP 429", now);
    const cooledPlan = router.plan(
      candidates,
      { model: "auto", messages: [{ role: "user", content: "Debug stack trace" }] },
      { strategy: "smart" },
      { now: now + 1000 },
    );
    assert.notEqual(cooledPlan.ordered[0].key, "p2/claude-opus-4-1");
    assert.equal(cooledPlan.ordered[cooledPlan.ordered.length - 1].key, "p2/claude-opus-4-1");
  });
});

describe("protocol.js", () => {
  it("translates OpenAI Chat <-> Anthropic Messages (including tools & system)", () => {
    const req = openAiChatToAnthropicRequest(
      {
        model: "auto",
        messages: [
          { role: "system", content: "Be concise" },
          { role: "user", content: "Run check" },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "ping",
              description: "Ping host",
              parameters: { type: "object", properties: { host: { type: "string" } } },
            },
          },
        ],
        tool_choice: "auto",
        max_tokens: 512,
      },
      "claude-sonnet-4-5",
    );
    assert.equal(req.model, "claude-sonnet-4-5");
    assert.equal(req.system, "Be concise");
    assert.equal(req.max_tokens, 512);
    assert.equal(req.tools[0].name, "ping");

    const resp = anthropicToOpenAiChatResponse(
      {
        id: "msg_1",
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "text", text: "Done" },
          { type: "tool_use", id: "tu_1", name: "ping", input: { host: "1.1.1.1" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 20 },
      },
      "claude-sonnet-4-5",
    );
    assert.equal(resp.choices[0].message.content, "Done");
    assert.equal(resp.choices[0].message.reasoning_content, "plan");
    assert.equal(resp.choices[0].message.tool_calls[0].function.name, "ping");
    assert.equal(resp.choices[0].finish_reason, "tool_calls");
    assert.equal(resp.usage.total_tokens, 30);
  });

  it("translates OpenAI Chat <-> OpenAI Responses", () => {
    const req = openAiChatToResponsesRequest(
      {
        model: "auto",
        messages: [
          { role: "developer", content: "Sys" },
          { role: "user", content: "Hello" },
        ],
        max_completion_tokens: 256,
      },
      "gpt-5-codex",
    );
    assert.equal(req.model, "gpt-5-codex");
    assert.equal(req.instructions, "Sys");
    assert.equal(req.max_output_tokens, 256);

    const resp = responsesToOpenAiChatResponse(
      {
        id: "resp_1",
        output: [{ type: "message", content: [{ type: "output_text", text: "Hi there" }] }],
        usage: { input_tokens: 5, output_tokens: 7 },
      },
      "gpt-5-codex",
    );
    assert.equal(resp.choices[0].message.content, "Hi there");
    assert.equal(resp.usage.total_tokens, 12);
  });
});

describe("server.js + stdio MCP server", () => {
  it("routes requests, fails over on 429, translates Anthropic SSE, and rejects bad tokens", async () => {
    let failingHits = 0;
    const failingOpenAi = await startMockServer((_req, res) => {
      failingHits += 1;
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    });

    const mockAnthropic = await startMockServer((req, res, body) => {
      assert.equal(req.url, "/v1/messages");
      assert.equal(req.headers["x-api-key"], "sk-ant");
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 4 } } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Xin " } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "chào" } })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_ok",
          content: [{ type: "text", text: "OK from Claude" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 3, output_tokens: 5 },
        }),
      );
    });

    const router = new ModelRouter();
    const candidates = [
      {
        key: "fast-p/gpt-5-mini",
        providerId: "fast-p",
        providerName: "Fast",
        modelId: "gpt-5-mini",
        apiType: "openai-chat-completions",
        baseUrl: failingOpenAi.baseUrl,
        apiKey: "sk-fast",
        headers: {},
      },
      {
        key: "ant-p/claude-sonnet-4-5",
        providerId: "ant-p",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4-5",
        apiType: "anthropic-messages",
        baseUrl: `http://127.0.0.1:${mockAnthropic.port}`,
        apiKey: "sk-ant",
        headers: {},
      },
    ];

    const gw = createGatewayServer({
      router,
      getSettings: () => ({ strategy: "smart", cooldownSeconds: 60 }),
      getCandidates: async () => candidates,
    });
    await gw.start(0);

    try {
      const unauth = await fetch(`${gw.baseUrl}/models`);
      assert.equal(unauth.status, 401);

      const health = await fetch(`http://127.0.0.1:${gw.port}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.candidates, 2);

      const chatRes = await fetch(`${gw.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gw.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "auto",
          messages: [{ role: "user", content: "Hi" }],
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.equal(failingHits, 1);
      assert.equal(chatRes.headers.get("x-hcode-gateway-provider"), "ant-p");
      assert.equal(chatRes.headers.get("x-hcode-gateway-model"), "claude-sonnet-4-5");
      assert.equal(chatRes.headers.get("x-hcode-gateway-attempts"), "2");
      const chatJson = await chatRes.json();
      assert.equal(chatJson.choices[0].message.content, "OK from Claude");

      const streamRes = await fetch(`${gw.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${gw.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "auto",
          stream: true,
          messages: [{ role: "user", content: "Hi again" }],
        }),
      });
      assert.equal(streamRes.status, 200);
      assert.equal(failingHits, 1, "cooled-down model should be skipped");
      const sseText = await streamRes.text();
      assert.match(sseText, /Xin /);
      assert.match(sseText, /chào/);
      assert.match(sseText, /\[DONE\]/);
    } finally {
      await gw.stop();
      await failingOpenAi.close();
      await mockAnthropic.close();
    }
  });

  it("runs as a stdio MCP server, auto-registers hcode-gateway/auto, and serves MCP tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hcode-gw-mcp-"));
    const v2Dir = join(dir, ".hcode", "v2");
    const dataPath = join(dir, ".hcode", "cli", "plugins", "data", "model-gateway");
    await mkdir(v2Dir, { recursive: true });
    await mkdir(dataPath, { recursive: true });

    const providerFile = join(v2Dir, "provider_config.json");
    await writeFile(
      providerFile,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "demo",
                providerName: "Demo",
                enabled: true,
                config: {
                  group: "standard-personal",
                  access: { type: "api-key", apiKey: "sk-demo" },
                  api: { type: "openai-chat-completions", baseUrl: "https://api.example.invalid/v1" },
                  personalModelIds: ["gpt-5-mini", "gpt-5"],
                  modelOrder: ["gpt-5-mini", "gpt-5"],
                  visibility: "visible",
                },
              },
            ],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        },
      }),
    );

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        HCODE_GATEWAY_DATA: dataPath,
        HCODE_GATEWAY_STRATEGY: "smart",
        HCODE_GATEWAY_PORT: "0",
        HCODE_GATEWAY_AUTO_REGISTER: "true",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pending = new Map();
    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      const resolver = pending.get(msg.id);
      if (resolver) {
        pending.delete(msg.id);
        resolver(msg);
      }
    });

    const rpc = (id, method, params) =>
      new Promise((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => rejectMsg(new Error(`RPC timeout: ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolveMsg(msg);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      const init = await rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      assert.equal(init.result.serverInfo.name, "model-gateway");

      const list = await rpc(2, "tools/list", {});
      const toolNames = list.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("gateway_status"));
      assert.ok(toolNames.includes("gateway_preview_route"));

      const status = await rpc(3, "tools/call", { name: "gateway_status", arguments: {} });
      const data = status.result.structuredContent;
      assert.equal(data.running, true);
      assert.equal(data.registration.registered, true);
      assert.equal(data.registration.upToDate, true);
      assert.equal(data.candidates.length, 2);

      const preview = await rpc(4, "tools/call", {
        name: "gateway_preview_route",
        arguments: { prompt: "Refactor this TypeScript service and fix race condition" },
      });
      assert.equal(preview.result.structuredContent.tier, "strong");
      assert.equal(preview.result.structuredContent.selected.key, "demo/gpt-5");

      await rpc(5, "tools/call", {
        name: "gateway_set_strategy",
        arguments: { strategy: "round-robin" },
      });
      const savedOverrides = JSON.parse(
        await readFile(join(dataPath, "runtime-settings.json"), "utf8"),
      );
      assert.equal(savedOverrides.strategy, "round-robin");

      const cfg = JSON.parse(await readFile(providerFile, "utf8"));
      const gwRule = cfg.config.providerConfigRules.providerRules.find(
        (r) => r.providerId === GATEWAY_PROVIDER_ID,
      );
      assert.ok(gwRule);
      assert.deepEqual(gwRule.config.personalModelIds, [GATEWAY_AUTO_MODEL_ID]);
    } finally {
      rl.close();
      child.stdin.end();
      await new Promise((r) => child.once("exit", r));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
