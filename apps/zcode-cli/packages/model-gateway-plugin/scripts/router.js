export const VALID_STRATEGIES = new Set(["smart", "priority", "round-robin"]);

const FAST_MODEL_PATTERN =
  /(?:^|[-_./:])(mini|nano|micro|flash|lite|haiku|instant|small|tiny|fast|air|turbo|scout|spark|3b|4b|7b|8b|9b|12b|14b)(?:$|[-_./:]|\d)/i;

const STRONG_MODEL_PATTERN =
  /(?:^|[-_./:])(opus|o1|o3|o4|r1|r2|reasoner|thinking|pro|ultra|max|codex|coder|gpt-5|gpt5|claude-4|sonnet-4|glm-4\.5|glm-4\.6|glm-5|70b|72b|120b|235b|405b|480b|671b)(?:$|[-_./:]|\d)/i;

const VISION_MODEL_PATTERN =
  /(gpt-4o|gpt-4\.1|gpt-5|gpt-4-turbo|o3|o4-mini|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gemini|pixtral|llava|internvl|minicpm-v|qwen[\d.]*-?vl|glm-4(?:\.\d+)?v|(?:^|[-_./:])(vl|vision)(?:$|[-_./:]))/i;

const STRONG_PROMPT_PATTERN =
  /```|\b(refactor|architect|architecture|debug|stack\s*trace|traceback|exception|segfault|deadlock|race\s*condition|algorithm|benchmark|optimize|security|vulnerability|exploit|migration|database\s*schema|sql\s*query|regex|proof|theorem|derive|typescript|javascript|python|rust|golang|c\+\+|kubernetes|docker|ci\/cd|unit\s*test|integration\s*test|pull\s*request|diff|patch|implement|code\s*review|root\s*cause)\b|(tái\s*cấu\s*trúc|kiến\s*trúc|gỡ\s*lỗi|sửa\s*lỗi|phân\s*tích\s*sâu|tối\s*ưu|thuật\s*toán|bảo\s*mật|lỗ\s*hổng|chứng\s*minh|triển\s*khai|viết\s*code|review\s*code|nguyên\s*nhân\s*gốc|kiểm\s*thử|hệ\s*thống)/i;

const FAST_PROMPT_PATTERN =
  /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|ping|test|chào|xin chào|cảm ơn|tạm biệt|dịch|translate|summarize|tóm tắt|viết lại|rewrite|format|fix typo|sửa chính tả|define|giải thích ngắn|là gì|what is)\b/i;

const TIER_FALLBACK_ORDER = {
  fast: ["fast", "balanced", "strong"],
  balanced: ["balanced", "strong", "fast"],
  strong: ["strong", "balanced", "fast"],
  vision: ["vision", "strong", "balanced", "fast"],
};

export function normalizeStrategy(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return VALID_STRATEGIES.has(value) ? value : "smart";
}

export function inferModelTier(modelId) {
  const id = String(modelId ?? "").trim();
  if (!id) return "balanced";
  // Check fast before strong so models like gpt-5-mini, o4-mini, gemini-2.5-flash, claude-haiku-4-5 stay fast.
  if (FAST_MODEL_PATTERN.test(id)) return "fast";
  if (STRONG_MODEL_PATTERN.test(id)) return "strong";
  return "balanced";
}

export function inferModelSupportsVision(modelId) {
  return VISION_MODEL_PATTERN.test(String(modelId ?? ""));
}

function contentContainsImage(content) {
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const type = part.type;
    if (
      type === "image_url" ||
      type === "image" ||
      type === "input_image" ||
      Boolean(part.image_url)
    ) {
      return true;
    }
    if (type === "tool_result" && contentContainsImage(part.content)) {
      return true;
    }
  }
  return false;
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks = [];
  for (const part of content) {
    if (typeof part === "string") {
      chunks.push(part);
    } else if (part && typeof part === "object") {
      if (typeof part.text === "string") chunks.push(part.text);
      else if (typeof part.input_text === "string") chunks.push(part.input_text);
      else if (typeof part.content === "string") chunks.push(part.content);
    }
  }
  return chunks.join("\n");
}

/**
 * Inspect an incoming Chat Completions / Responses / Anthropic Messages payload
 * and classify which model tier best fits it.
 */
export function classifyRequest(payload) {
  const body = payload && typeof payload === "object" ? payload : {};
  let hasImage = false;
  let totalChars = 0;
  let messageCount = 0;
  let lastUserText = "";

  if (typeof body.system === "string") {
    totalChars += body.system.length;
  } else if (Array.isArray(body.system)) {
    totalChars += extractTextFromContent(body.system).length;
  }
  if (typeof body.instructions === "string") {
    totalChars += body.instructions.length;
  }

  const messages = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : typeof body.input === "string"
        ? [{ role: "user", content: body.input }]
        : [];

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    messageCount += 1;
    if (contentContainsImage(msg.content)) {
      hasImage = true;
    }
    const text = extractTextFromContent(msg.content);
    totalChars += text.length;
    if (msg.role === "user" && text.trim()) {
      lastUserText = text.trim();
    }
  }

  const toolCount = Array.isArray(body.tools) ? body.tools.length : 0;
  const requestsReasoning = Boolean(
    (body.reasoning_effort && body.reasoning_effort !== "none" && body.reasoning_effort !== "minimal") ||
      (body.reasoning && typeof body.reasoning === "object" && body.reasoning.effort && body.reasoning.effort !== "none") ||
      (body.thinking && typeof body.thinking === "object" && body.thinking.type === "enabled"),
  );

  if (hasImage) {
    return {
      tier: "vision",
      reason: "image_input",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  if (requestsReasoning) {
    return {
      tier: "strong",
      reason: "reasoning_requested",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  if (totalChars >= 16_000 || messageCount >= 14) {
    return {
      tier: "strong",
      reason: "long_context",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  if (STRONG_PROMPT_PATTERN.test(lastUserText)) {
    return {
      tier: "strong",
      reason: "complex_or_coding_prompt",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  if (toolCount >= 6 && lastUserText.length > 260) {
    return {
      tier: "strong",
      reason: "multi_tool_task",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  if (
    lastUserText.length > 0 &&
    lastUserText.length <= 220 &&
    messageCount <= 4 &&
    totalChars < 4_000 &&
    (FAST_PROMPT_PATTERN.test(lastUserText) || (toolCount === 0 && lastUserText.length <= 140))
  ) {
    return {
      tier: "fast",
      reason: "short_simple_prompt",
      metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
    };
  }

  return {
    tier: "balanced",
    reason: "general_prompt",
    metrics: { messageCount, totalChars, toolCount, lastUserChars: lastUserText.length },
  };
}

function findCandidateBySelector(candidates, selector) {
  const trimmed = typeof selector === "string" ? selector.trim() : "";
  if (!trimmed) return null;
  const exact = candidates.find((c) => c.key === trimmed);
  if (exact) return exact;
  return candidates.find((c) => c.modelId === trimmed) ?? null;
}

export class ModelRouter {
  #cooldowns = new Map();
  #roundRobinCursor = 0;
  #history = [];
  #maxHistory;
  #lastSelection = null;

  constructor(options = {}) {
    this.#maxHistory = options.maxHistory ?? 30;
  }

  isCoolingDown(key, now = Date.now()) {
    const until = this.#cooldowns.get(key);
    if (!until) return false;
    if (until <= now) {
      this.#cooldowns.delete(key);
      return false;
    }
    return true;
  }

  getCooldownRemainingMs(key, now = Date.now()) {
    const until = this.#cooldowns.get(key);
    if (!until || until <= now) {
      this.#cooldowns.delete(key);
      return 0;
    }
    return until - now;
  }

  markFailure(key, cooldownSeconds, reason, now = Date.now()) {
    const secs = Number.isFinite(cooldownSeconds) && cooldownSeconds > 0 ? cooldownSeconds : 60;
    this.#cooldowns.set(key, now + secs * 1_000);
    return { key, cooldownUntil: now + secs * 1_000, reason };
  }

  markSuccess(key) {
    this.#cooldowns.delete(key);
  }

  clearCooldowns() {
    this.#cooldowns.clear();
  }

  recordDecision(entry) {
    this.#lastSelection = entry;
    this.#history.unshift(entry);
    if (this.#history.length > this.#maxHistory) {
      this.#history.length = this.#maxHistory;
    }
  }

  getHistory() {
    return [...this.#history];
  }

  getLastSelection() {
    return this.#lastSelection;
  }

  describeCandidates(candidates, now = Date.now()) {
    return candidates.map((candidate) => ({
      key: candidate.key,
      providerId: candidate.providerId,
      providerName: candidate.providerName,
      modelId: candidate.modelId,
      apiType: candidate.apiType,
      baseUrl: candidate.baseUrl,
      tier: inferModelTier(candidate.modelId),
      supportsVision: inferModelSupportsVision(candidate.modelId),
      cooldownRemainingSec: Math.ceil(this.getCooldownRemainingMs(candidate.key, now) / 1_000),
    }));
  }

  plan(candidates, payload, settings = {}, options = {}) {
    const now = options.now ?? Date.now();
    const dryRun = options.dryRun === true;
    const strategy = normalizeStrategy(settings.strategy);
    const classification = classifyRequest(payload);
    const requestedModel =
      typeof payload?.model === "string" ? payload.model.trim() : "auto";

    if (!Array.isArray(candidates) || candidates.length === 0) {
      return {
        strategy,
        classification,
        requestedModel,
        ordered: [],
      };
    }

    const explicitRequested =
      requestedModel && requestedModel.toLowerCase() !== "auto"
        ? findCandidateBySelector(candidates, requestedModel)
        : null;

    const healthy = [];
    const cooled = [];
    for (const candidate of candidates) {
      if (this.isCoolingDown(candidate.key, now)) cooled.push(candidate);
      else healthy.push(candidate);
    }
    cooled.sort(
      (a, b) => (this.#cooldowns.get(a.key) ?? 0) - (this.#cooldowns.get(b.key) ?? 0),
    );

    const seen = new Set();
    const ordered = [];
    const pushUnique = (item) => {
      if (!item || seen.has(item.key)) return;
      seen.add(item.key);
      ordered.push(item);
    };

    if (explicitRequested && !this.isCoolingDown(explicitRequested.key, now)) {
      pushUnique(explicitRequested);
    }

    if (strategy === "round-robin") {
      if (healthy.length > 0) {
        const start = this.#roundRobinCursor % healthy.length;
        if (!dryRun) {
          this.#roundRobinCursor = (this.#roundRobinCursor + 1) % healthy.length;
        }
        for (let i = 0; i < healthy.length; i += 1) {
          pushUnique(healthy[(start + i) % healthy.length]);
        }
      }
    } else if (strategy === "priority") {
      for (const item of healthy) pushUnique(item);
    } else {
      const tierOverrideMap = {
        fast: settings.fastModel,
        balanced: settings.balancedModel,
        strong: settings.strongModel,
        vision: settings.visionModel,
      };
      const override = findCandidateBySelector(healthy, tierOverrideMap[classification.tier]);
      if (override) pushUnique(override);

      const fallbackTiers = TIER_FALLBACK_ORDER[classification.tier] ?? TIER_FALLBACK_ORDER.balanced;
      for (const tier of fallbackTiers) {
        for (const item of healthy) {
          if (tier === "vision") {
            if (inferModelSupportsVision(item.modelId)) pushUnique(item);
          } else if (inferModelTier(item.modelId) === tier) {
            pushUnique(item);
          }
        }
      }
      for (const item of healthy) pushUnique(item);
    }

    if (explicitRequested) pushUnique(explicitRequested);
    for (const item of cooled) pushUnique(item);

    return {
      strategy,
      classification,
      requestedModel,
      ordered,
    };
  }
}
