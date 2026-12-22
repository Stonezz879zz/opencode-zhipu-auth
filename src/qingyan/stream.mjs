// 清言 SSE 事件流解析、工具调用信封与 OpenAI 兼容响应转换。

import {
  AUTH_CODES,
  DEFAULT_MODEL,
  RATE_CODES,
} from "./constants.mjs";
import { isObject, sseData } from "../common.mjs";
import { QingyanError, businessCode, messageOf } from "./http.mjs";
import {
  CLOSER_FOR,
  MAX_TOOL_OPENER,
  OLD_TOOL_CLOSE,
  OLD_TOOL_OPEN,
  TOOL_CLOSE,
  TOOL_OPEN,
  TOOL_OPENERS,
} from "./prompt.mjs";
import { randomHex } from "./sign.mjs";

const TEXT_TYPES = new Set(["text", "code", "execution_output"]);
const THINK_TYPES = new Set(["think", "quote_result"]);

function findOpener(text) {
  let found = null;
  for (const marker of TOOL_OPENERS) {
    const at = text.indexOf(marker);
    if (at < 0) continue;
    if (!found || at < found.at) found = { at, marker };
  }
  return found;
}

function normalizeForCompare(text) {
  return String(text ?? "").replace(/[^\p{L}\p{N}]/gu, "");
}

function isMeaningfulChar(char) {
  return /[\p{L}\p{N}]/u.test(char);
}

export function diffDelta(previous, next) {
  if (next === previous) return "";
  if (next.startsWith(previous)) return next.slice(previous.length);
  const oldText = normalizeForCompare(previous);
  const newText = normalizeForCompare(next);
  if (newText.length === 0) return next;
  if (newText.length > oldText.length && newText.startsWith(oldText)) {
    let seen = 0;
    let cut = 0;
    while (cut < next.length && seen < oldText.length) {
      if (isMeaningfulChar(next[cut])) seen += 1;
      cut += 1;
    }
    return next.slice(cut);
  }
  if (oldText.length > newText.length && oldText.startsWith(newText) && next.length > 4) return "";
  if (newText === oldText && !next.includes("\n")) return "";
  return next;
}

function isStaleRewind(previous, next) {
  if (next.length >= previous.length) return false;
  const oldText = normalizeForCompare(previous);
  const newText = normalizeForCompare(next);
  return newText.length > 0 && oldText.startsWith(newText);
}

function stripPromptEcho(full, prompt) {
  const text = String(prompt ?? "").trim();
  if (!text) return full;
  const at = full.indexOf(text);
  if (at >= 0 && at < 8) return full.slice(at + text.length);
  return full;
}

function renderPart(part) {
  let text = "";
  let reasoning = "";
  if (!isObject(part) || !Array.isArray(part.content)) return { text, reasoning };
  const showType = String(part.meta_data?.show_type ?? part.meta?.show_type ?? "");
  const toolDisplay = showType.startsWith("mc_tool_result");
  const addText = (value) => {
    if (!value) return;
    text += value;
  };
  for (const item of part.content) {
    if (!isObject(item)) continue;
    if (item.type === "tool_calls" || item.type === "tool_result") continue;
    if (TEXT_TYPES.has(item.type)) {
      // Agent 模式下 show_type=mc_tool_result* 的 text 是云端工具输出，不作为最终回答正文。
      if (!toolDisplay) addText(String(item.text ?? item.code ?? item.content ?? ""));
    } else if (THINK_TYPES.has(item.type)) {
      reasoning += String(item.think ?? item.content ?? item.text ?? "");
    } else if (item.type === "image") {
      const images = Array.isArray(item.image) ? item.image : Array.isArray(item.images) ? item.images : [];
      for (const image of images) {
        const url = isObject(image) ? String(image.image_url ?? image.url ?? "").trim() : typeof image === "string" ? image.trim() : "";
        if (url) {
          if (text && !text.endsWith("\n")) text += "\n";
          text += `![](${url})`;
        }
      }
    } else if (item.type === "file" || item.type === "report") {
      const file = isObject(item.file)
        ? item.file
        : isObject(item.report?.file_list?.[0])
          ? item.report.file_list[0]
          : null;
      if (file) {
        const url = String(file.file_url ?? file.preview_url ?? file.source_url ?? "").trim();
        const name = String(file.file_name ?? file.name ?? file.comment ?? "文件").trim();
        if (url) {
          if (text && !text.endsWith("\n")) text += "\n";
          text += `[${name}](${url})`;
        } else if (file.comment) {
          addText(String(file.comment));
        }
      }
    }
  }
  return { text, reasoning };
}

export async function* ssePayloads(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  let reachedEnd = false;

  const consumeEvent = () => {
    if (dataLines.length === 0) return "";
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    return payload && payload !== "[DONE]" ? payload : "";
  };
  const processLine = (line) => {
    const clean = line.replace(/\r$/, "");
    if (!clean) return consumeEvent();
    if (!clean.startsWith("data:")) return "";
    dataLines.push(clean.slice(5).replace(/^ /, ""));
    return "";
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEnd = true;
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const payload = processLine(line);
        if (payload) yield payload;
      }
    }
    if (buffer) {
      const payload = processLine(buffer);
      if (payload) yield payload;
      buffer = "";
    }
    const payload = consumeEvent();
    if (payload) yield payload;
  } finally {
    if (!reachedEnd) {
      try {
        await reader.cancel();
      } catch {
        // 流可能已被客户端或上游关闭。
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // 流已经结束。
    }
  }
}

export function frameError(frame, { authKind = "access" } = {}) {
  const nested = frame?.error ?? frame?.last_error;
  const payload = isObject(nested) && Object.keys(nested).length > 0 ? nested : frame;
  const code = businessCode(payload) || businessCode(frame);
  const message =
    messageOf(payload) ||
    messageOf(frame) ||
    String(frame?.last_error?.intervene_text ?? "").trim() ||
    "清言流式响应返回错误";
  if (code === -1001 || code === 10040) {
    return new QingyanError(`清言积分不足：${message}`, {
      kind: "quota",
      status: 402,
      code: "insufficient_credits",
      signIn: "kept",
    });
  }
  if (code === 10062) {
    return new QingyanError(`清言正在排队：${message}`, {
      kind: "rate_limit",
      status: 429,
      code: "queued",
      signIn: "kept",
    });
  }
  if (code === 10063) {
    return new QingyanError(`清言模型访问受限：${message}`, {
      kind: "forbidden",
      status: 403,
      code: "model_access_limited",
      signIn: "kept",
    });
  }
  if (code === -1010) {
    return new QingyanError(`清言会员额度受限：${message}`, {
      kind: "forbidden",
      status: 403,
      code: "vip_limit",
      signIn: "kept",
    });
  }
  if (code === -1009) {
    return new QingyanError(`清言任务数超限：${message}`, {
      kind: "rate_limit",
      status: 429,
      code: "task_limit",
      signIn: "kept",
    });
  }
  if (code === 10024) {
    return new QingyanError(`本次对话已被终止：${message}`, {
      kind: "invalid",
      status: 400,
      code: "conversation_terminated",
    });
  }
  if (AUTH_CODES.has(code)) {
    return new QingyanError(`清言登录态已失效：${message}`, {
      kind: "auth",
      status: 401,
      code: "sign_in_expired",
      signIn: authKind === "refresh" ? "expired" : "",
    });
  }
  if (RATE_CODES.has(code)) {
    return new QingyanError(`清言暂时拒绝了请求：${message}`, {
      kind: "rate_limit",
      status: 429,
      code: code === 40012 ? "risk_control" : "rate_limited",
      signIn: "kept",
    });
  }
  return new QingyanError(message, {
    kind: "upstream",
    status: 502,
    code: code ? `qingyan_${code}` : "stream_error",
  });
}

export async function* streamChatEvents(body, { prompt, signal } = {}) {
  const order = [];
  const texts = new Map();
  const thoughts = new Map();
  let previousText = "";
  let previousReasoning = "";
  let conversationId = "";
  let finished = false;
  let sawFrame = false;

  for await (const payload of ssePayloads(body)) {
    if (signal?.aborted) throw new DOMException("请求已取消", "AbortError");
    let frame;
    try {
      frame = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!isObject(frame)) continue;
    sawFrame = true;
    const cid = frame.conversation_id ?? frame.meta_data?.conversation_id ?? "";
    if (cid) conversationId = String(cid);
    if (frame.status === "error") throw frameError(frame);
    if (frame.status === "intervene") {
      const said = String(frame.last_error?.intervene_text ?? messageOf(frame.last_error) ?? "").trim();
      throw new QingyanError(said || "清言内容被安全策略拦截（intervene）", {
        kind: "invalid",
        status: 400,
        code: "content_intervened",
      });
    }
    if (typeof frame.status === "number" && frame.status !== 0 && frame.status !== 200) {
      throw frameError(frame);
    }
    if (frame.status === "finish") finished = true;

    const topPush = frame.meta_data?.if_increase_push;
    const frameFull = frame.meta_data?.full === true;
    const parts = Array.isArray(frame.parts) ? frame.parts : [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (!isObject(part)) continue;
      const key = String(part.logic_id ?? part.id ?? `#${index}`);
      if (!texts.has(key)) {
        order.push(key);
        texts.set(key, "");
        thoughts.set(key, "");
      }
      const rendered = renderPart(part);
      const partPush = part.meta_data?.if_increase_push;
      let append;
      if (typeof partPush === "boolean") append = partPush;
      else if (typeof topPush === "boolean") append = topPush;
      else if (frameFull || part.meta_data?.full === true) append = false;
      else append = part.status !== "finish";
      if (append) {
        texts.set(key, (texts.get(key) ?? "") + rendered.text);
        thoughts.set(key, (thoughts.get(key) ?? "") + rendered.reasoning);
      } else {
        texts.set(key, rendered.text);
        thoughts.set(key, rendered.reasoning);
      }
    }

    const fullText = stripPromptEcho(
      order
        .map((key) => texts.get(key) ?? "")
        .filter(Boolean)
        .join("\n"),
      prompt,
    );
    const fullReasoning = order
      .map((key) => thoughts.get(key) ?? "")
      .filter(Boolean)
      .join("\n");
    const reasoningDelta = diffDelta(previousReasoning, fullReasoning);
    const textDelta = diffDelta(previousText, fullText);
    if (!isStaleRewind(previousText, fullText)) previousText = fullText;
    previousReasoning = fullReasoning;
    if (reasoningDelta) yield { type: "reasoning", delta: reasoningDelta };
    if (textDelta) yield { type: "text", delta: textDelta };
    if (finished) break;
  }

  if (signal?.aborted) throw new DOMException("请求已取消", "AbortError");
  if (!sawFrame) {
    throw new QingyanError("清言没有返回任何数据帧（登录态或风控异常）。", {
      kind: "protocol",
      status: 502,
      code: "empty_stream",
    });
  }
  if (!finished) {
    throw new QingyanError("清言流式响应在结束帧前中断（可能被风控或网络截断），请重试。", {
      kind: "protocol",
      status: 502,
      code: "stream_truncated",
    });
  }
  yield { type: "done", conversationId, finished };
}

function firstBalancedJson(raw) {
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function repairJsonArguments(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const escaped = text.replace(/\\(?![\\"/bfnrtu])/g, "\\\\");
  for (const candidate of [text, escaped, firstBalancedJson(text), text + "}", escaped + "}"]) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (isObject(parsed)) return JSON.stringify(parsed);
    } catch {
      // 尝试下一种修复方式。
    }
  }
  return null;
}

function dedupeCalls(calls) {
  const seen = new Set();
  const out = [];
  for (const call of calls) {
    const key = `${call.name}\u0000${call.arguments}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(call);
  }
  return out;
}

function normalizeToolCall(call) {
  if (!isObject(call)) return null;
  const fn = isObject(call.function) ? call.function : call;
  const name = String(fn.name ?? call.name ?? call.toolName ?? "").trim();
  if (!name) return null;
  let args = fn.arguments ?? call.arguments ?? call.input ?? call.input_json ?? {};
  if (typeof args !== "string") {
    try {
      args = JSON.stringify(args);
    } catch {
      args = "{}";
    }
  }
  return {
    id: String(call.id ?? call.toolCallId ?? `call_${randomHex().slice(0, 20)}`),
    name,
    arguments: args,
  };
}

export function parseToolCalls(raw) {
  const text = String(raw ?? "");
  if (!text.trim()) return null;
  const calls = [];
  const pattern = /\[call:\s*([^\]\n]+?)\s*\]([\s\S]*?)\[\/call\]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const name = match[1].trim();
    if (!name) continue;
    calls.push({
      id: `call_${randomHex().slice(0, 20)}`,
      name,
      arguments: repairJsonArguments(match[2]) ?? "{}",
    });
  }
  if (calls.length) return dedupeCalls(calls);

  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  const body = start >= 0 && end > start ? text.slice(start, end + 1) : text.trim();
  try {
    const parsed = JSON.parse(body);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const call = normalizeToolCall(item);
        if (call) calls.push(call);
      }
    }
  } catch {
    return null;
  }
  return calls.length ? dedupeCalls(calls) : null;
}

export function salvagePartialCall(raw) {
  const match = /\[call:\s*([^\]\n]+?)\s*\]([\s\S]*)$/.exec(String(raw ?? ""));
  if (!match) return null;
  const name = match[1].trim();
  if (!name) return null;
  const args = repairJsonArguments(match[2]);
  if (!args) return null;
  return [{ id: `call_${randomHex().slice(0, 20)}`, name, arguments: args }];
}

export function splitToolEnvelope(text) {
  const raw = String(text ?? "");
  const opener = findOpener(raw);
  if (!opener) return { content: raw, calls: null };
  const closer = CLOSER_FOR.get(opener.marker) ?? TOOL_CLOSE;
  const closeAt = raw.indexOf(closer, opener.at + opener.marker.length);
  const body =
    closeAt >= 0
      ? raw.slice(opener.at + opener.marker.length, closeAt)
      : raw.slice(opener.at + opener.marker.length);
  const calls = parseToolCalls(body) ?? salvagePartialCall(body);
  if (!calls) return { content: raw, calls: null };
  return { content: raw.slice(0, opener.at).trimEnd(), calls };
}

export function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 3.2);
}

export function usageOf(prompt, completion, reasoning) {
  const inputTokens = estimateTokens(prompt);
  const outputTokens = estimateTokens(completion);
  const reasoningTokens = estimateTokens(reasoning);
  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    ...(reasoningTokens ? { completion_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
  };
}

export function completionId() {
  return `chatcmpl-${randomHex().slice(0, 24)}`;
}

function chunkPayload({ id, created, model, delta, finishReason = null }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

export async function* openAIStream(events, { input, prompt = "", onDone } = {}) {
  const model = String(input?.model ?? DEFAULT_MODEL);
  const id = completionId();
  const created = Math.floor(Date.now() / 1000);
  let buffer = "";
  let toolMode = false;
  let activeCloser = TOOL_CLOSE;
  let toolRaw = "";
  let text = "";
  let reasoningText = "";
  let conversationId = "";
  let emittedToolCalls = 0;

  const contentChunk = (delta) => {
    if (!delta) return null;
    text += delta;
    return chunkPayload({ id, created, model, delta: { content: delta } });
  };
  const reasoningChunk = (delta) => {
    if (!delta) return null;
    reasoningText += delta;
    return chunkPayload({ id, created, model, delta: { reasoning_content: delta } });
  };

  for await (const event of events) {
    if (event.type === "reasoning") {
      if (!toolMode) {
        const chunk = reasoningChunk(event.delta);
        if (chunk) yield sseData(chunk);
      }
      continue;
    }
    if (event.type === "text") {
      if (toolMode) {
        toolRaw += event.delta;
        continue;
      }
      buffer += event.delta;
      const opener = findOpener(buffer);
      if (opener) {
        const head = buffer.slice(0, opener.at);
        const rest = buffer.slice(opener.at + opener.marker.length);
        buffer = "";
        const chunk = contentChunk(head);
        if (chunk) yield sseData(chunk);
        toolMode = true;
        activeCloser = CLOSER_FOR.get(opener.marker) ?? TOOL_CLOSE;
        toolRaw = rest;
        continue;
      }
      if (buffer.length > MAX_TOOL_OPENER) {
        const safeLength = buffer.length - (MAX_TOOL_OPENER - 1);
        const head = buffer.slice(0, safeLength);
        buffer = buffer.slice(safeLength);
        const chunk = contentChunk(head);
        if (chunk) yield sseData(chunk);
      }
      continue;
    }
    if (event.type === "done") conversationId = event.conversationId || "";
  }

  if (toolMode) {
    const closeAt = toolRaw.indexOf(activeCloser);
    const body = closeAt >= 0 ? toolRaw.slice(0, closeAt) : toolRaw;
    const calls = parseToolCalls(body) ?? salvagePartialCall(body);
    if (calls?.length) {
      for (let index = 0; index < calls.length; index += 1) {
        emittedToolCalls += 1;
        yield sseData(
          chunkPayload({
            id,
            created,
            model,
            delta: {
              tool_calls: [
                {
                  index,
                  id: calls[index].id,
                  type: "function",
                  function: { name: calls[index].name, arguments: calls[index].arguments },
                },
              ],
            },
          }),
        );
      }
    } else {
      const chunk = contentChunk(`${TOOL_OPEN}\n${body}`);
      if (chunk) yield sseData(chunk);
    }
  } else if (buffer) {
    const chunk = contentChunk(buffer);
    if (chunk) yield sseData(chunk);
  }

  if (!text && emittedToolCalls === 0) {
    throw new QingyanError("清言本轮没有返回正文或工具调用（可能被风控或截断），可以直接重试。", {
      kind: "protocol",
      status: 502,
      code: "empty_response",
    });
  }

  const finishReason = emittedToolCalls > 0 ? "tool_calls" : "stop";
  yield sseData(chunkPayload({ id, created, model, delta: {}, finishReason }));
  if (input?.stream_options?.include_usage) {
    yield sseData({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [],
      usage: usageOf(prompt, text, reasoningText),
    });
  }
  yield "data: [DONE]\n\n";
  if (typeof onDone === "function") {
    try {
      onDone({ conversationId, text, reasoning: reasoningText });
    } catch {
      // 清理回调失败不影响响应。
    }
  }
}

export async function collectChat(events) {
  let text = "";
  let reasoning = "";
  let conversationId = "";
  for await (const event of events) {
    if (event.type === "text") text += event.delta;
    else if (event.type === "reasoning") reasoning += event.delta;
    else if (event.type === "done") conversationId = event.conversationId || "";
  }
  return { text, reasoning, conversationId };
}

export { OLD_TOOL_CLOSE, OLD_TOOL_OPEN, TOOL_CLOSE, TOOL_OPEN };
