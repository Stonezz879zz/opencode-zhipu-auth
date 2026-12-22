// 把 OpenAI Chat Completions 请求映射成清言网页的单轮对话提示词。

import {
  CHAT_SPEC,
  DEFAULT_ASSISTANT_ID,
  EFFORT_KEYS,
  MAX_TOOL_PROMPT_CHARS,
  WEB_EFFORT_FOR,
} from "./constants.mjs";
import { isObject } from "../common.mjs";
import { QingyanError } from "./http.mjs";
import { specForModel } from "./models.mjs";
import { randomHex } from "./sign.mjs";

const TOOL_OPEN = "[function_calls]";
const TOOL_CLOSE = "[/function_calls]";
const OLD_TOOL_OPEN = "<<<TOOL_CALLS>>>";
const OLD_TOOL_CLOSE = "<<<END_TOOL_CALLS>>>";
const TOOL_OPENERS = [TOOL_OPEN, OLD_TOOL_OPEN];
export const MAX_TOOL_OPENER = Math.max(...TOOL_OPENERS.map((marker) => marker.length));
export const CLOSER_FOR = new Map([
  [TOOL_OPEN, TOOL_CLOSE],
  [OLD_TOOL_OPEN, OLD_TOOL_CLOSE],
]);
export { TOOL_OPEN, TOOL_CLOSE, OLD_TOOL_OPEN, OLD_TOOL_CLOSE, TOOL_OPENERS };

const TEXT_TYPES = new Set(["text", "code", "execution_output"]);
const THINK_TYPES = new Set(["think", "tool_result", "quote_result"]);

export function textFromContent(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (!isObject(item)) return "";
        if (TEXT_TYPES.has(item.type) || item.type === "input_text" || item.type === "output_text") {
          return String(item.text ?? item.content ?? "");
        }
        if (item.type === "image" || item.type === "image_url" || item.type === "input_image") {
          return "[图片未发送：清言网页通道当前只发送文本]";
        }
        if (item.type === "reasoning") return "";
        if (typeof item.text === "string") return item.text;
        if (typeof item.content === "string") return item.content;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (isObject(content)) return textFromContent(content.text ?? content.content ?? "");
  return String(content);
}

function toolArguments(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "{}";
  try {
    return JSON.stringify(value);
  } catch {
    return "{}";
  }
}

function normalizeToolCall(call) {
  if (!isObject(call)) return null;
  const fn = isObject(call.function) ? call.function : call;
  const name = String(fn.name ?? call.name ?? call.toolName ?? "").trim();
  if (!name) return null;
  return {
    id: String(call.id ?? call.toolCallId ?? `call_${randomHex().slice(0, 16)}`),
    name,
    arguments: toolArguments(fn.arguments ?? call.arguments ?? call.input ?? call.input_json ?? {}),
  };
}

function toolEnvelope(calls) {
  const lines = [TOOL_OPEN];
  for (const call of calls) lines.push(`[call:${call.name}]${call.arguments}[/call]`);
  lines.push(TOOL_CLOSE);
  return lines.join("\n");
}

export function renderTranscript(messages) {
  const lines = [];
  const nameById = new Map();

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message)) continue;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const openAiCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const raw of [...blocks, ...openAiCalls]) {
      if (!isObject(raw)) continue;
      if (raw.type === "tool-call" || raw.type === "function_call" || raw.function || raw.tool_calls) {
        const call = normalizeToolCall(raw);
        if (call) nameById.set(call.id, call.name);
      }
    }
    for (const raw of openAiCalls) {
      const call = normalizeToolCall(raw);
      if (call) nameById.set(call.id, call.name);
    }
  }

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isObject(message)) continue;
    const role = String(message.role ?? "user");
    const blocks = Array.isArray(message.content) ? message.content : [];

    if (role === "system" || role === "developer") {
      const text = textFromContent(message.content).trim();
      if (text) lines.push(`<|system|>\n${text}`);
      continue;
    }

    if (role === "assistant") {
      const parts = [];
      if (Array.isArray(message.content)) {
        for (const block of blocks) {
          if (typeof block === "string") {
            if (block) parts.push(block);
            continue;
          }
          if (!isObject(block)) continue;
          if (block.type === "reasoning") continue;
          if (block.type === "tool-call" || block.type === "function_call") {
            const call = normalizeToolCall(block);
            if (call) parts.push(toolEnvelope([call]));
            continue;
          }
          const text = textFromContent(block);
          if (text) parts.push(text);
        }
      } else {
        const text = textFromContent(message.content);
        if (text) parts.push(text);
      }
      for (const raw of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const call = normalizeToolCall(raw);
        if (call) parts.push(toolEnvelope([call]));
      }
      const text = parts.join("\n").trim();
      if (text) lines.push(`<|assistant|>\n${text}`);
      continue;
    }

    const toolResults = [];
    for (const block of blocks) {
      if (!isObject(block)) continue;
      if (block.type === "tool-result") {
        const id = String(block.toolCallId ?? block.tool_call_id ?? block.id ?? "");
        const name = nameById.get(id);
        const head = `[TOOL_RESULT for ${id || "unknown"}]${name ? ` (${name})` : ""}${
          block.isError ? "（失败）" : ""
        }`;
        toolResults.push(`${head}\n${textFromContent(block.content ?? block.result ?? block.output)}`);
      }
    }
    if (role === "tool" || message.tool_call_id) {
      const id = String(message.tool_call_id ?? message.toolCallId ?? "");
      const name = nameById.get(id);
      const head = `[TOOL_RESULT for ${id || "unknown"}]${name ? ` (${name})` : ""}`;
      toolResults.push(`${head}\n${textFromContent(message.content)}`);
    }
    const text = textFromContent(message.content).trim();
    const isToolMessage = role === "tool" || Boolean(message.tool_call_id);
    if (text && !isToolMessage) lines.push(`${role === "assistant" ? "<|assistant|>" : "<|user|>"}\n${text}`);
    if (toolResults.length) lines.push(toolResults.join("\n\n"));
  }

  return lines.join("\n\n");
}

function normalizeTools(tools) {
  const out = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!isObject(tool)) continue;
    const fn = isObject(tool.function) ? tool.function : tool;
    const name = String(fn.name ?? "").trim();
    if (!name) continue;
    out.push({
      name,
      description: String(fn.description ?? "").trim(),
      parameters: isObject(fn.parameters) ? fn.parameters : isObject(fn.input_schema) ? fn.input_schema : {},
    });
  }
  return out;
}

function pickToolExample(tools) {
  for (const tool of tools) {
    const properties = isObject(tool.parameters.properties) ? tool.parameters.properties : {};
    const required = Array.isArray(tool.parameters.required) ? tool.parameters.required : [];
    const key = required.find((name) => isObject(properties[name]) && properties[name].type === "string");
    if (key) return { name: tool.name, args: JSON.stringify({ [key]: "示例值" }) };
  }
  const first = tools[0];
  return first ? { name: first.name, args: "{}" } : null;
}

export function renderToolInstructions(tools, toolChoice) {
  if (toolChoice === "none") return "";
  let usable = normalizeTools(tools);
  if (usable.length === 0) return "";
  if (isObject(toolChoice) && isObject(toolChoice.function) && toolChoice.function.name) {
    usable = usable.filter((tool) => tool.name === toolChoice.function.name);
    if (usable.length === 0) return "";
  }

  const detailed = [];
  const omitted = [];
  let used = 0;
  for (const tool of usable) {
    const entry = `- ${tool.name}：${tool.description || "（无描述）"}\n  参数：${JSON.stringify(tool.parameters)}`;
    if (used + entry.length <= MAX_TOOL_PROMPT_CHARS) {
      detailed.push(entry);
      used += entry.length;
    } else {
      omitted.push(tool.name);
    }
  }
  const example = pickToolExample(usable);
  const lines = [
    "## 工具调用协议（必须严格遵守）",
    "需要调用工具时，你的整条回复只能是下面这个块；块外不要写解释、思考或前后缀：",
    TOOL_OPEN,
    '[call:工具名]{"参数名":"参数值"}[/call]',
    TOOL_CLOSE,
    "",
    "规则：",
    "1. 工具名必须与下方列表完全一致，绝不允许发明工具名。",
    "2. 必需的参数一个都不能少，参数必须是合法 JSON 对象。",
    "3. 不要用 Markdown 代码块包裹，不要输出 JSON 数组。",
    "4. 一次调用多个工具时，每个调用各占一对 [call:…]…[/call]，放在同一个块里。",
    "5. 不需要工具时，直接正常回答，不要输出这个块。",
    "6. 你没有浏览器、联网抓取或 file:// 能力；需要本地信息只能调用下方工具。",
    ...(toolChoice === "required" ? ["7. 本轮必须调用至少一个工具。"] : []),
    "",
  ];
  if (example) {
    lines.push("正确示例：", TOOL_OPEN, `[call:${example.name}]${example.args}[/call]`, TOOL_CLOSE, "");
  }
  lines.push(`## 可用工具（${detailed.length} 个）`, ...detailed);
  if (omitted.length) lines.push("", `未展开的工具（不要猜测参数）：${omitted.join("、")}`);
  lines.push("", "工具结果会以 [TOOL_RESULT for 调用 id] (工具名) 的形式回灌。");
  return lines.join("\n");
}

function responseFormatInstruction(responseFormat) {
  if (!isObject(responseFormat)) return "";
  if (responseFormat.type === "json_object") {
    return "只输出一个合法的 JSON 对象，不要输出 JSON 之外的文字。";
  }
  if (responseFormat.type === "json_schema") {
    const schema = responseFormat.json_schema?.schema ?? responseFormat.schema;
    if (schema === undefined) return "只输出一个合法的 JSON 对象，不要输出 JSON 之外的文字。";
    return `只输出一个符合以下 JSON Schema 的合法 JSON 对象，不要输出 JSON 之外的文字：\n${
      typeof schema === "string" ? schema : JSON.stringify(schema)
    }`;
  }
  return "";
}

function requestedEffort(input) {
  if (isObject(input?.thinking) && input.thinking.type === "disabled") return "low";
  if (input?.thinking === false) return "low";
  if (input?.thinking === true) return "high";
  const raw = String(input?.reasoning_effort ?? input?.reasoning?.effort ?? "").trim().toLowerCase();
  if (!raw) return "high";
  if (["none", "minimal", "off", "disabled", "low", "fast"].includes(raw)) return "low";
  if (["max", "xhigh", "deep", "deep_thinking"].includes(raw)) return "max";
  if (["high", "medium", "thinking"].includes(raw)) return "high";
  return "high";
}

function allowedEfforts(spec) {
  const list = Array.isArray(spec?.efforts) ? spec.efforts.filter((key) => EFFORT_KEYS.includes(key)) : [];
  return list.length ? EFFORT_KEYS.filter((key) => list.includes(key)) : [...EFFORT_KEYS];
}

function clampEffort(key, efforts) {
  if (efforts.includes(key)) return key;
  if (key === "low") return efforts[0];
  if (key === "max") return efforts[efforts.length - 1];
  const target = EFFORT_KEYS.indexOf(key);
  return efforts.reduce((best, current) => {
    const delta = Math.abs(EFFORT_KEYS.indexOf(current) - target);
    const bestDelta = Math.abs(EFFORT_KEYS.indexOf(best) - target);
    return delta < bestDelta ? current : best;
  }, efforts[0]);
}

export function isAgentMode(spec) {
  return spec?.mode === "chat_agent" || spec?.mode === "engine_agent";
}

/**
 * 把请求里的思考档位映射成清言 meta_data.reasoning_effort：
 * - 普通网页对话 / 深度研究（legacy assistant 接口）："" / thinking / deep_thinking
 * - Agent 任务/AgentMore/引擎（agent-api / engine 接口）：low / high / max
 */
export function reasoningEffortFor(input, spec) {
  const resolved = spec ?? specForModel(input?.model);
  if (resolved?.chatMode === "deep_research") return undefined;
  const key = clampEffort(requestedEffort(input), allowedEfforts(resolved));
  if (isAgentMode(resolved)) return key;
  return WEB_EFFORT_FOR[key] ?? "";
}

export function buildPrompt(input, spec) {
  const resolved = spec ?? specForModel(input?.model);
  const transcript = renderTranscript(input?.messages).trim();
  if (!transcript) {
    throw new QingyanError("请求里没有可发送的消息。", {
      kind: "invalid",
      status: 400,
      code: "empty_messages",
    });
  }
  const tools = resolved.tool === false ? [] : input?.tools;
  const toolText = renderToolInstructions(tools, input?.tool_choice);
  const extras = [];
  const format = responseFormatInstruction(input?.response_format);
  if (format) extras.push(format);
  if (Number.isFinite(Number(input?.max_tokens)) && Number(input.max_tokens) > 0) {
    extras.push(`本次回答请控制在约 ${Math.trunc(Number(input.max_tokens))} 个 token 以内。`);
  }
  if (input?.stop !== undefined && input?.stop !== null) {
    const stops = Array.isArray(input.stop) ? input.stop : [input.stop];
    if (stops.length) extras.push(`遇到以下停止序列时立即停止：${stops.map(String).join("、")}`);
  }

  const head =
    "【对话记录】下面是你（assistant）与用户的完整对话，请接着最后一条继续作答；不要复述、评论或分析这段记录本身。";
  const tail = [
    "<|assistant|>",
    "（现在轮到你。需要工具就按上面的协议输出调用块；否则只输出给用户的最终答案。）",
    "（禁止旁白与自述推理；用用户使用的语言回答。）",
  ].join("\n");

  return [head, "", transcript, toolText ? `\n\n${toolText}` : "", extras.length ? `\n\n${extras.join("\n\n")}` : "", "", tail].join(
    "\n",
  );
}

export function mapChatRequest(input, spec) {
  const body = isObject(input) ? input : {};
  const resolved = spec ?? specForModel(body.model);
  const prompt = buildPrompt(body, resolved);
  const effort = reasoningEffortFor(body, resolved);

  if (isAgentMode(resolved)) {
    // 新版清言 Agent 通用流（/agent-api/chat/stream 与 /mainchat-api/engine/stream）
    const meta = {
      cogview: { rm_label_watermark: false },
      is_test: false,
      input_question_type: "xxxx",
      channel: "",
      chat_mode: resolved.mode,
      reasoning_effort: effort ?? "high",
      ...(resolved.selectedModel ? { selected_model: resolved.selectedModel } : {}),
      is_networking: resolved.networking !== false,
      platform: "pc",
      mcp_list: [],
    };
    return {
      assistant_id: DEFAULT_ASSISTANT_ID,
      conversation_id: "",
      chat_type: "user_chat",
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      meta_data: meta,
    };
  }

  const meta = {
    channel: "",
    draft_id: "",
    chat_mode: resolved.chatMode || "",
    is_networking: resolved.networking === true,
    quote_log_id: "",
    platform: "pc",
    if_plus_model: true,
    input_question_type: "xxxx",
    is_test: false,
    cogview: { rm_label_watermark: false },
  };
  if (resolved.selectedModel) meta.selected_model = resolved.selectedModel;
  if (effort !== undefined) meta.reasoning_effort = effort;

  return {
    assistant_id: DEFAULT_ASSISTANT_ID,
    conversation_id: "",
    project_id: "",
    chat_type: "user_chat",
    messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
    meta_data: meta,
  };
}
