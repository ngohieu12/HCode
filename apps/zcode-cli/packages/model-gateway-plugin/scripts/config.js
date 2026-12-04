import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const GATEWAY_PROVIDER_ID = "hcode-gateway";
export const GATEWAY_PROVIDER_NAME = "Auto Gateway";
export const GATEWAY_AUTO_MODEL_ID = "auto";
export const PERSONAL_PROVIDER_CONFIG_FILE_NAME = "provider_config.json";

const SUPPORTED_API_TYPES = new Set([
  "openai-chat-completions",
  "openai-responses",
  "anthropic-messages",
]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Derive `<dataBaseDir>/.hcode/v2/provider_config.json` from the plugin dataPath
 * (`<dataBaseDir>/.hcode/cli/plugins/data/<pluginDir>`) when available.
 */
export function resolveDataRootFromPluginDataPath(dataPath) {
  if (typeof dataPath !== "string" || !dataPath.trim()) return null;
  let cursor = resolve(dataPath);
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    if (basename(cursor) === ".hcode") {
      return cursor;
    }
    cursor = parent;
  }
  return null;
}

/**
 * Resolve the exact path to HCode's `provider_config.json`.
 * Priority:
 *   1. Explicit `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` env var
 *   2. Derived `.hcode` root from plugin `dataPath`
 *   3. `dataBaseDir` in `{home}/.hcode/v2/setting.json`
 *   4. `ZCODE_DATA_BASE_DIR` env var
 *   5. `{home}/.hcode/v2/provider_config.json`
 */
export async function resolveProviderConfigPath(options = {}) {
  const env = options.env ?? process.env;
  const explicit = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim();
  if (explicit) return explicit;

  const fromDataPath = resolveDataRootFromPluginDataPath(options.dataPath);
  if (fromDataPath) {
    const candidate = join(fromDataPath, "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
    if (existsSync(candidate) || existsSync(join(fromDataPath, "v2"))) {
      return candidate;
    }
  }

  const home =
    options.homeDir?.trim() ||
    env.HOME?.trim() ||
    env.USERPROFILE?.trim() ||
    homedir();

  const settingsFile = join(home, ".hcode", "v2", "setting.json");
  try {
    const rawSettings = await readFile(settingsFile, "utf8");
    const parsed = JSON.parse(rawSettings);
    const customBase = typeof parsed?.dataBaseDir === "string" ? parsed.dataBaseDir.trim() : "";
    if (customBase) {
      return join(customBase, ".hcode", "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
    }
  } catch {
    // setting.json absent or unreadable — continue with default resolution.
  }

  const envBase = env.ZCODE_DATA_BASE_DIR?.trim();
  if (envBase) {
    return join(envBase, ".hcode", "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
  }

  return join(home, ".hcode", "v2", PERSONAL_PROVIDER_CONFIG_FILE_NAME);
}

function createEmptyProviderConfigDocument() {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [],
      },
      modelConfigRules: {
        providerModelRules: [],
        manualProviderModelRules: [],
      },
    },
  };
}

export async function readProviderConfigDocument(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.config)) {
      return null;
    }
    return parsed;
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return createEmptyProviderConfigDocument();
    }
    return null;
  }
}

function normalizeUrlBase(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function isSelfGatewayUrl(baseUrl, selfPort) {
  if (!selfPort) return false;
  try {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    return isLoopback && port === selfPort;
  } catch {
    return false;
  }
}

function collectDisabledModels(doc) {
  const disabled = new Set();
  const modelRules = doc?.config?.modelConfigRules;
  if (!isRecord(modelRules)) return disabled;
  for (const listKey of ["providerModelRules", "manualProviderModelRules"]) {
    const rules = modelRules[listKey];
    if (!Array.isArray(rules)) continue;
    for (const rule of rules) {
      if (!isRecord(rule)) continue;
      if (
        typeof rule.providerId === "string" &&
        typeof rule.modelId === "string" &&
        isRecord(rule.config) &&
        rule.config.enabled === false
      ) {
        disabled.add(`${rule.providerId}\0${rule.modelId}`);
      }
    }
  }
  return disabled;
}

function orderedUniqueModelIds(config) {
  const personal = Array.isArray(config.personalModelIds)
    ? config.personalModelIds.filter((id) => typeof id === "string" && id.trim().length > 0)
    : [];
  const personalSet = new Set(personal);
  const order = Array.isArray(config.modelOrder)
    ? config.modelOrder.filter((id) => typeof id === "string" && personalSet.has(id))
    : [];
  const seen = new Set();
  const result = [];
  for (const id of [...order, ...personal]) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Extract all usable candidate models from a `provider_config.json` document,
 * respecting `providerOrder` and `modelOrder` and strictly excluding `hcode-gateway`
 * (and any URL pointing back to our own local loopback port) to prevent routing loops.
 */
export function extractCandidateModels(doc, options = {}) {
  const selfPort = options.selfPort ?? 0;
  const rules = doc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return [];

  const disabledModels = collectDisabledModels(doc);
  const providerOrder = Array.isArray(doc?.config?.providerOrder)
    ? doc.config.providerOrder.filter((id) => typeof id === "string")
    : [];
  const orderRank = new Map(providerOrder.map((id, idx) => [id, idx]));

  const sortedRules = [...rules]
    .map((rule, index) => ({ rule, index }))
    .sort((a, b) => {
      const rankA = orderRank.has(a.rule?.providerId)
        ? orderRank.get(a.rule.providerId)
        : Number.MAX_SAFE_INTEGER;
      const rankB = orderRank.has(b.rule?.providerId)
        ? orderRank.get(b.rule.providerId)
        : Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return a.index - b.index;
    });

  const candidates = [];
  for (const { rule } of sortedRules) {
    if (!isRecord(rule)) continue;
    const providerId = typeof rule.providerId === "string" ? rule.providerId.trim() : "";
    if (!providerId || providerId === GATEWAY_PROVIDER_ID) continue;
    if (rule.enabled === false) continue;

    const cfg = rule.config;
    if (!isRecord(cfg)) continue;
    if (cfg.visibility === "hidden") continue;

    const api = cfg.api;
    if (!isRecord(api)) continue;
    const apiType = typeof api.type === "string" ? api.type : "";
    if (!SUPPORTED_API_TYPES.has(apiType)) continue;

    const baseUrl = normalizeUrlBase(api.baseUrl);
    if (!baseUrl || isSelfGatewayUrl(baseUrl, selfPort)) continue;

    const access = cfg.access;
    if (!isRecord(access)) continue;
    if (access.type !== "api-key" && access.type !== "zhipu-coding-plan-api-key") continue;
    const apiKey = typeof access.apiKey === "string" ? access.apiKey.trim() : "";
    if (!apiKey) continue;

    const headers = {};
    if (isRecord(api.headers)) {
      for (const [k, v] of Object.entries(api.headers)) {
        if (typeof v === "string" && k.trim()) headers[k] = v;
      }
    }

    const providerName =
      typeof rule.providerName === "string" && rule.providerName.trim()
        ? rule.providerName.trim()
        : providerId;

    for (const modelId of orderedUniqueModelIds(cfg)) {
      if (disabledModels.has(`${providerId}\0${modelId}`)) continue;
      candidates.push({
        key: `${providerId}/${modelId}`,
        providerId,
        providerName,
        modelId,
        apiType,
        baseUrl,
        apiKey,
        headers,
      });
    }
  }
  return candidates;
}

export async function atomicWritePrivateJson(filePath, data) {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    try {
      await chmod(tempPath, 0o600);
    } catch {
      // chmod can be a no-op on Windows filesystems.
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Strictly update only the `hcode-gateway` provider rule inside `provider_config.json`,
 * preserving every user provider, model rule, order entry, and defaultModelSelection.
 * Matches `@zcode/provider-node`'s `storedProviderConfigSchema` (`schemaVersion: 1`).
 */
export async function upsertGatewayProviderConfig(filePath, options) {
  const { baseUrl, apiKey, setAsDefault = false } = options;
  const doc = await readProviderConfigDocument(filePath);
  if (!doc) {
    throw new Error(`Invalid or unsupported provider_config.json at ${filePath}`);
  }

  const nextConfig = { ...doc.config };
  const existingProviderRules = Array.isArray(nextConfig.providerConfigRules?.providerRules)
    ? [...nextConfig.providerConfigRules.providerRules]
    : [];

  const gatewayRule = {
    providerId: GATEWAY_PROVIDER_ID,
    providerName: GATEWAY_PROVIDER_NAME,
    enabled: true,
    config: {
      group: "standard-personal",
      access: {
        type: "api-key",
        apiKey,
      },
      api: {
        type: "openai-chat-completions",
        baseUrl: baseUrl.replace(/\/+$/, ""),
      },
      personalModelIds: [GATEWAY_AUTO_MODEL_ID],
      modelOrder: [GATEWAY_AUTO_MODEL_ID],
      visibility: "visible",
    },
  };

  const existingIndex = existingProviderRules.findIndex(
    (rule) => isRecord(rule) && rule.providerId === GATEWAY_PROVIDER_ID,
  );
  if (existingIndex >= 0) {
    existingProviderRules[existingIndex] = gatewayRule;
  } else {
    existingProviderRules.unshift(gatewayRule);
  }

  nextConfig.providerConfigRules = {
    providerRules: existingProviderRules,
  };

  if (!isRecord(nextConfig.modelConfigRules)) {
    nextConfig.modelConfigRules = {
      providerModelRules: [],
      manualProviderModelRules: [],
    };
  }

  if (Array.isArray(nextConfig.providerOrder)) {
    if (!nextConfig.providerOrder.includes(GATEWAY_PROVIDER_ID)) {
      nextConfig.providerOrder = [GATEWAY_PROVIDER_ID, ...nextConfig.providerOrder];
    }
  }

  if (setAsDefault) {
    nextConfig.defaultModelSelection = {
      providerId: GATEWAY_PROVIDER_ID,
      modelId: GATEWAY_AUTO_MODEL_ID,
    };
  }

  const nextDoc = {
    schemaVersion: 1,
    config: nextConfig,
  };

  await atomicWritePrivateJson(filePath, nextDoc);
  return nextDoc;
}

export async function removeGatewayProviderConfig(filePath) {
  const doc = await readProviderConfigDocument(filePath);
  if (!doc) return false;

  const existingProviderRules = Array.isArray(doc.config.providerConfigRules?.providerRules)
    ? doc.config.providerConfigRules.providerRules
    : [];
  const filtered = existingProviderRules.filter(
    (rule) => !(isRecord(rule) && rule.providerId === GATEWAY_PROVIDER_ID),
  );
  if (filtered.length === existingProviderRules.length) {
    return false;
  }

  const nextConfig = {
    ...doc.config,
    providerConfigRules: {
      providerRules: filtered,
    },
  };

  if (Array.isArray(nextConfig.providerOrder)) {
    nextConfig.providerOrder = nextConfig.providerOrder.filter((id) => id !== GATEWAY_PROVIDER_ID);
  }
  if (
    isRecord(nextConfig.defaultModelSelection) &&
    nextConfig.defaultModelSelection.providerId === GATEWAY_PROVIDER_ID
  ) {
    delete nextConfig.defaultModelSelection;
  }

  if (isRecord(nextConfig.modelConfigRules)) {
    nextConfig.modelConfigRules = {
      providerModelRules: Array.isArray(nextConfig.modelConfigRules.providerModelRules)
        ? nextConfig.modelConfigRules.providerModelRules.filter(
            (r) => !(isRecord(r) && r.providerId === GATEWAY_PROVIDER_ID),
          )
        : [],
      manualProviderModelRules: Array.isArray(nextConfig.modelConfigRules.manualProviderModelRules)
        ? nextConfig.modelConfigRules.manualProviderModelRules.filter(
            (r) => !(isRecord(r) && r.providerId === GATEWAY_PROVIDER_ID),
          )
        : [],
    };
  }

  await atomicWritePrivateJson(filePath, {
    schemaVersion: 1,
    config: nextConfig,
  });
  return true;
}

export function isGatewayProviderRegistered(doc, expectedBaseUrl) {
  const rules = doc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { registered: false, upToDate: false, isDefault: false };
  const rule = rules.find((item) => isRecord(item) && item.providerId === GATEWAY_PROVIDER_ID);
  if (!rule) return { registered: false, upToDate: false, isDefault: false };
  const currentUrl = normalizeUrlBase(rule?.config?.api?.baseUrl);
  const targetUrl = expectedBaseUrl ? normalizeUrlBase(expectedBaseUrl) : null;
  const isDefault =
    isRecord(doc?.config?.defaultModelSelection) &&
    doc.config.defaultModelSelection.providerId === GATEWAY_PROVIDER_ID &&
    doc.config.defaultModelSelection.modelId === GATEWAY_AUTO_MODEL_ID;
  return {
    registered: true,
    enabled: rule.enabled !== false,
    upToDate: targetUrl ? currentUrl === targetUrl && rule.enabled !== false : rule.enabled !== false,
    isDefault,
  };
}
