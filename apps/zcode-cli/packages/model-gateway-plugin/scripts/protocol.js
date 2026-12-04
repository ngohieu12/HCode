import { randomUUID } from "node:crypto";

const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;

function joinEndpoint(baseUrl, path) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  if (cleanPath.startsWith("/v1/") && /\/v1$/i.test(cleanBase)) {
    return `${cleanBase}${cleanPath.slice(3)}`;
  }
  return `${cleanBase}${cleanPath}`;
}

function buildAuthHeaders(candidate) {
  const headers = {
    "content-type": "application/json",
    ...candidate.headers,
  };
  if (candidate.apiType === "anthropic-messages") {
    headers["x-api-key"] = candidate.apiKey;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "anthropic-version")) {
      headers["anthropic-version"] = ANTHROPIC_VERSION;
    }
  } else {
    headers.authorization = `Bearer ${candidate.apiKey}`;
  }
  return headers;
}

function safeJsonParse(text, fallback = {}) {
  if (typeof text !== "string" || !text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function extractPlainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof part.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function convertImagePartToAnthropic(part) {
  const url = typeof part?.image_url === "string" ? part.image_url : part?.image_url?.url;
  if (typeof url !== "string" || !url) return null;
  const dataMatch = /^data:([^;]+);base64,(.+)$/i.exec(url);
  if (dataMatch) {
    return {
      type: "image",
      source: {
        type: "base64",
        media_type: dataMatch[1],
        data: dataMatch[2],
      },
    };
  }
  return {
    type: "image",
    source: {
      type: "url",
      url,
    },
  };
}

function convertOpenAiContentToAnthropic(content) {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    if (typeof part === "string" && part) {
      blocks.push({ type: "text", text: part });
    } else if (part && typeof part === "object") {
      if (part.type === "text" && typeof part.text === "string" && part.text) {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image_url" || part.image_url) {
        const img = convertImagePartToAnthropic(part);
        if (img) blocks.push(img);
      }
    }
  }
  return blocks;
}

export function openAiChatToAnthropicRequest(body, modelId) {
  const systemParts = [];
  const messages = [];
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];

  const appendMessage = (role, blocks) => {
    if (!blocks.length) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of rawMessages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractPlainText(msg.content);
      if (text.trim()) systemParts.push(text);
      continue;
    }
    if (msg.role === "tool") {
      const toolUseId = typeof msg.tool_call_id === "string" ? msg.tool_call_id : `tool_${randomUUID()}`;
      appendMessage("user", [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          content: extractPlainText(msg.content),
        },
      ]);
      continue;
    }
    if (msg.role === "assistant") {
      const blocks = convertOpenAiContentToAnthropic(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (!call || typeof call !== "object") continue;
          const fn = call.function ?? {};
          blocks.push({
            type: "tool_use",
            id: typeof call.id === "string" ? call.id : `call_${randomUUID()}`,
            name: typeof fn.name === "string" ? fn.name : "tool",
            input: safeJsonParse(
              typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
              {},
            ),
          });
        }
      }
      appendMessage("assistant", blocks);
      continue;
    }
    const blocks = convertOpenAiContentToAnthropic(msg.content);
    appendMessage("user", blocks.length ? blocks : [{ type: "text", text: "" }]);
  }

  const maxTokens =
    Number.isInteger(body?.max_completion_tokens) && body.max_completion_tokens > 0
      ? body.max_completion_tokens
      : Number.isInteger(body?.max_tokens) && body.max_tokens > 0
        ? body.max_tokens
        : DEFAULT_ANTHROPIC_MAX_TOKENS;

  const out = {
    model: modelId,
    max_tokens: maxTokens,
    messages,
    ...(body?.stream ? { stream: true } : {}),
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    ...(typeof body?.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body?.top_p === "number" ? { top_p: body.top_p } : {}),
  };

  if (Array.isArray(body?.stop) && body.stop.length) {
    out.stop_sequences = body.stop.filter((s) => typeof s === "string");
  } else if (typeof body?.stop === "string" && body.stop) {
    out.stop_sequences = [body.stop];
  }

  if (Array.isArray(body?.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && t.type === "function" && t.function?.name)
      .map((t) => ({
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        input_schema: t.function.parameters ?? { type: "object", properties: {} },
      }));
  }

  if (body?.tool_choice === "required") {
    out.tool_choice = { type: "any" };
  } else if (body?.tool_choice === "auto") {
    out.tool_choice = { type: "auto" };
  } else if (body?.tool_choice && typeof body.tool_choice === "object" && body.tool_choice.function?.name) {
    out.tool_choice = { type: "tool", name: body.tool_choice.function.name };
  }

  return out;
}

function mapAnthropicStopReason(reason) {
  switch (reason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "end_turn":
    case "stop_sequence":
    default:
      return "stop";
  }
}

export function anthropicToOpenAiChatResponse(data, modelId) {
  const contentBlocks = Array.isArray(data?.content) ? data.content : [];
  const textParts = [];
  const reasoningParts = [];
  const toolCalls = [];

  for (const block of contentBlocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      reasoningParts.push(block.thinking);
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: typeof block.id === "string" ? block.id : `call_${randomUUID()}`,
        type: "function",
        function: {
          name: typeof block.name === "string" ? block.name : "tool",
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const promptTokens = Number(data?.usage?.input_tokens ?? 0);
  const completionTokens = Number(data?.usage?.output_tokens ?? 0);

  return {
    id: typeof data?.id === "string" ? `chatcmpl-${data.id}` : `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: textParts.length ? textParts.join("") : null,
          ...(reasoningParts.length ? { reasoning_content: reasoningParts.join("") } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapAnthropicStopReason(data?.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function openAiChatToResponsesRequest(body, modelId) {
  const instructions = [];
  const input = [];
  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];

  for (const msg of rawMessages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractPlainText(msg.content);
      if (text.trim()) instructions.push(text);
      continue;
    }
    if (msg.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: typeof msg.tool_call_id === "string" ? msg.tool_call_id : `call_${randomUUID()}`,
        output: extractPlainText(msg.content),
      });
      continue;
    }
    if (msg.role === "assistant") {
      const text = extractPlainText(msg.content);
      if (text) input.push({ role: "assistant", content: text });
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (!call?.function?.name) continue;
          input.push({
            type: "function_call",
            call_id: call.id ?? `call_${randomUUID()}`,
            name: call.function.name,
            arguments:
              typeof call.function.arguments === "string"
                ? call.function.arguments
                : JSON.stringify(call.function.arguments ?? {}),
          });
        }
      }
      continue;
    }
    if (Array.isArray(msg.content)) {
      const parts = [];
      for (const part of msg.content) {
        if (part?.type === "text" && typeof part.text === "string") {
          parts.push({ type: "input_text", text: part.text });
        } else if (part?.type === "image_url" || part?.image_url) {
          const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          if (typeof url === "string" && url) {
            parts.push({ type: "input_image", image_url: url });
          }
        }
      }
      input.push({ role: "user", content: parts });
    } else {
      input.push({ role: "user", content: extractPlainText(msg.content) });
    }
  }

  const out = {
    model: modelId,
    input,
    ...(body?.stream ? { stream: true } : {}),
    ...(instructions.length ? { instructions: instructions.join("\n\n") } : {}),
    ...(typeof body?.temperature === "number" ? { temperature: body.temperature } : {}),
    ...(typeof body?.top_p === "number" ? { top_p: body.top_p } : {}),
  };

  const maxTokens = body?.max_completion_tokens ?? body?.max_tokens;
  if (Number.isInteger(maxTokens) && maxTokens > 0) {
    out.max_output_tokens = maxTokens;
  }

  if (Array.isArray(body?.tools) && body.tools.length) {
    out.tools = body.tools
      .filter((t) => t && t.type === "function" && t.function?.name)
      .map((t) => ({
        type: "function",
        name: t.function.name,
        ...(t.function.description ? { description: t.function.description } : {}),
        parameters: t.function.parameters ?? { type: "object", properties: {} },
      }));
  }

  return out;
}

export function responsesToOpenAiChatResponse(data, modelId) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const textParts = [];
  const toolCalls = [];

  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === "output_text" && typeof part.text === "string") {
          textParts.push(part.text);
        }
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id ?? item.id ?? `call_${randomUUID()}`,
        type: "function",
        function: {
          name: item.name ?? "tool",
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : JSON.stringify(item.arguments ?? {}),
        },
      });
    }
  }
  if (!textParts.length && typeof data?.output_text === "string" && data.output_text) {
    textParts.push(data.output_text);
  }

  const promptTokens = Number(data?.usage?.input_tokens ?? 0);
  const completionTokens = Number(data?.usage?.output_tokens ?? 0);

  return {
    id: typeof data?.id === "string" ? `chatcmpl-${data.id}` : `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: textParts.length ? textParts.join("") : null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function buildUpstreamRequest(incomingApiType, body, candidate) {
  const headers = buildAuthHeaders(candidate);

  if (incomingApiType === candidate.apiType) {
    const endpoint =
      candidate.apiType === "anthropic-messages"
        ? "/v1/messages"
        : candidate.apiType === "openai-responses"
          ? "/v1/responses"
          : "/v1/chat/completions";
    return {
      mode: "passthrough",
      url: joinEndpoint(candidate.baseUrl, endpoint),
      headers,
      body: { ...body, model: candidate.modelId },
    };
  }

  if (incomingApiType === "openai-chat-completions" && candidate.apiType === "anthropic-messages") {
    return {
      mode: "anthropic-to-openai-chat",
      url: joinEndpoint(candidate.baseUrl, "/v1/messages"),
      headers,
      body: openAiChatToAnthropicRequest(body, candidate.modelId),
    };
  }

  if (incomingApiType === "openai-chat-completions" && candidate.apiType === "openai-responses") {
    return {
      mode: "responses-to-openai-chat",
      url: joinEndpoint(candidate.baseUrl, "/v1/responses"),
      headers,
      body: openAiChatToResponsesRequest(body, candidate.modelId),
    };
  }

  return null;
}

async function* iterateSseEvents(readableStream) {
  const reader = readableStream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const rawEvent of parts) {
        const lines = rawEvent.split(/\r?\n/);
        let eventName = "";
        const dataLines = [];
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length) yield { event: eventName, data: dataLines.join("\n") };
      }
    }
    if (buffer.trim()) {
      const lines = buffer.split(/\r?\n/);
      let eventName = "";
      const dataLines = [];
      for (const line of lines) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length) yield { event: eventName, data: dataLines.join("\n") };
    }
  } finally {
    reader.releaseLock();
  }
}

function formatOpenAiSseChunk(id, created, modelId, delta, finishReason = null, usage) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model: modelId,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export async function pipeAnthropicSseToOpenAiChat(upstreamBody, res, modelId) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let toolIndex = -1;
  const blockToToolIndex = new Map();
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReason = "stop";

  for await (const { event, data } of iterateSseEvents(upstreamBody)) {
    if (data === "[DONE]") break;
    const parsed = safeJsonParse(data, null);
    if (!parsed) continue;
    const type = parsed.type ?? event;

    if (type === "message_start") {
      inputTokens = Number(parsed.message?.usage?.input_tokens ?? 0);
      if (!sentRole) {
        sentRole = true;
        res.write(formatOpenAiSseChunk(id, created, modelId, { role: "assistant", content: "" }));
      }
    } else if (type === "content_block_start") {
      const block = parsed.content_block;
      if (block?.type === "tool_use") {
        toolIndex += 1;
        blockToToolIndex.set(parsed.index, toolIndex);
        if (!sentRole) {
          sentRole = true;
          res.write(formatOpenAiSseChunk(id, created, modelId, { role: "assistant" }));
        }
        res.write(
          formatOpenAiSseChunk(id, created, modelId, {
            tool_calls: [
              {
                index: toolIndex,
                id: block.id ?? `call_${randomUUID()}`,
                type: "function",
                function: { name: block.name ?? "tool", arguments: "" },
              },
            ],
          }),
        );
      }
    } else if (type === "content_block_delta") {
      const delta = parsed.delta;
      if (!sentRole) {
        sentRole = true;
        res.write(formatOpenAiSseChunk(id, created, modelId, { role: "assistant" }));
      }
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        res.write(formatOpenAiSseChunk(id, created, modelId, { content: delta.text }));
      } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
        res.write(formatOpenAiSseChunk(id, created, modelId, { reasoning_content: delta.thinking }));
      } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const idx = blockToToolIndex.get(parsed.index) ?? Math.max(0, toolIndex);
        res.write(
          formatOpenAiSseChunk(id, created, modelId, {
            tool_calls: [{ index: idx, function: { arguments: delta.partial_json } }],
          }),
        );
      }
    } else if (type === "message_delta") {
      if (parsed.delta?.stop_reason) {
        finishReason = mapAnthropicStopReason(parsed.delta.stop_reason);
      }
      if (parsed.usage?.output_tokens !== undefined) {
        outputTokens = Number(parsed.usage.output_tokens);
      }
    }
  }

  res.write(
    formatOpenAiSseChunk(id, created, modelId, {}, finishReason, {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

export async function pipeResponsesSseToOpenAiChat(upstreamBody, res, modelId) {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  let sentRole = false;
  let toolIndex = -1;
  const itemToToolIndex = new Map();
  let sawToolCall = false;
  let usage;

  for await (const { event, data } of iterateSseEvents(upstreamBody)) {
    if (data === "[DONE]") break;
    const parsed = safeJsonParse(data, null);
    if (!parsed) continue;
    const type = parsed.type ?? event;

    if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
      if (!sentRole) {
        sentRole = true;
        res.write(formatOpenAiSseChunk(id, created, modelId, { role: "assistant" }));
      }
      res.write(formatOpenAiSseChunk(id, created, modelId, { content: parsed.delta }));
    } else if (type === "response.output_item.added" && parsed.item?.type === "function_call") {
      sawToolCall = true;
      toolIndex += 1;
      itemToToolIndex.set(parsed.item.id ?? parsed.output_index, toolIndex);
      if (!sentRole) {
        sentRole = true;
        res.write(formatOpenAiSseChunk(id, created, modelId, { role: "assistant" }));
      }
      res.write(
        formatOpenAiSseChunk(id, created, modelId, {
          tool_calls: [
            {
              index: toolIndex,
              id: parsed.item.call_id ?? parsed.item.id ?? `call_${randomUUID()}`,
              type: "function",
              function: { name: parsed.item.name ?? "tool", arguments: "" },
            },
          ],
        }),
      );
    } else if (type === "response.function_call_arguments.delta" && typeof parsed.delta === "string") {
      const idx =
        itemToToolIndex.get(parsed.item_id ?? parsed.output_index) ?? Math.max(0, toolIndex);
      res.write(
        formatOpenAiSseChunk(id, created, modelId, {
          tool_calls: [{ index: idx, function: { arguments: parsed.delta } }],
        }),
      );
    } else if (type === "response.completed" && parsed.response?.usage) {
      const p = Number(parsed.response.usage.input_tokens ?? 0);
      const c = Number(parsed.response.usage.output_tokens ?? 0);
      usage = { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
    }
  }

  res.write(
    formatOpenAiSseChunk(id, created, modelId, {}, sawToolCall ? "tool_calls" : "stop", usage),
  );
  res.write("data: [DONE]\n\n");
  res.end();
}
