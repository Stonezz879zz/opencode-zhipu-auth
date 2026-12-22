// 智谱开放平台的模型目录与请求体映射。

import {
  DEFAULT_MODEL,
  DISABLED_EFFORTS,
  MODEL_SPECS,
  MODALITY_KEYS,
  REASONING_FIELD,
  SUPPORTED_EFFORTS,
} from "./constants.mjs";
import { isObject } from "../common.mjs";

const MODEL_BY_ID = new Map(MODEL_SPECS.map((spec) => [spec.id, spec]));

function modalities(input) {
  const listed = Array.isArray(input) ? input : ["text"];
  return {
    input: MODALITY_KEYS.filter((key) => listed.includes(key)),
    output: ["text"],
  };
}

function variantsFor(spec) {
  if (!Array.isArray(spec.efforts) || spec.efforts.length === 0) return {};
  return Object.fromEntries(spec.efforts.map((effort) => [effort, { reasoningEffort: effort }]));
}

function reasoningOptionsFor(spec) {
  const options = [];
  if (spec.toggle || spec.forcedThinking) options.push({ type: "toggle" });
  if (Array.isArray(spec.efforts) && spec.efforts.length) {
    options.push({ type: "effort", values: [...spec.efforts] });
  }
  return options;
}

export function modelConfig(spec) {
  const input = modalities(spec.input);
  const attachment = input.input.some((kind) => kind !== "text");
  const cost = spec.cost ?? [0, 0, 0];
  const interleaved = { field: REASONING_FIELD };
  return {
    id: spec.id,
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: true,
    attachment,
    temperature: true,
    structured_output: spec.structured === true,
    modalities: input,
    interleaved,
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment,
      toolcall: true,
      input: Object.fromEntries(MODALITY_KEYS.map((kind) => [kind, input.input.includes(kind)])),
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved,
    },
    cost: {
      input: cost[0],
      output: cost[1],
      cache_read: cost[2],
      cache_write: 0,
    },
    release_date: spec.release ?? "",
    variants: variantsFor(spec),
    reasoning_options: reasoningOptionsFor(spec),
    status: "active",
  };
}

export function modelCatalog() {
  return Object.fromEntries(MODEL_SPECS.map((spec) => [spec.id, modelConfig(spec)]));
}

export function providerModel(spec, baseURL) {
  const model = modelConfig(spec);
  return {
    ...model,
    api: { id: spec.id, url: baseURL, npm: "@ai-sdk/openai-compatible" },
    cost: {
      ...model.cost,
      cache: { read: model.cost.cache_read, write: model.cost.cache_write },
    },
  };
}

export function specForModel(model) {
  if (typeof model !== "string" || !model.trim()) return null;
  const id = model.trim();
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return MODEL_BY_ID.get(bare) ?? MODEL_BY_ID.get(id) ?? null;
}

export function canonicalModelID(model) {
  if (typeof model !== "string" || !model.trim()) return DEFAULT_MODEL;
  const id = model.trim();
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return MODEL_BY_ID.has(bare) ? bare : id;
}

export function normalizeThinking(value) {
  if (typeof value === "boolean") return { type: value ? "enabled" : "disabled" };
  if (typeof value === "string") {
    const type = value.trim().toLowerCase();
    if (type === "enabled" || type === "true" || type === "auto") return { type: "enabled" };
    if (type === "disabled" || type === "false") return { type: "disabled" };
  }
  return value;
}

function setThinkingType(body, type) {
  const thinking = isObject(body.thinking) ? { ...body.thinking } : {};
  body.thinking = { ...thinking, type };
}

function enableThinkingIfDisabled(body) {
  if (isObject(body.thinking) && body.thinking.type === "disabled") setThinkingType(body, "enabled");
}

export function applyReasoning(body, spec) {
  if (spec?.forcedThinking) enableThinkingIfDisabled(body);

  if (body.reasoning_effort === undefined) return;
  if (typeof body.reasoning_effort !== "string") {
    delete body.reasoning_effort;
    return;
  }
  const raw = body.reasoning_effort.trim().toLowerCase();
  if (!raw) {
    delete body.reasoning_effort;
    return;
  }

  if (spec?.forcedThinking) {
    let effort = raw;
    if (DISABLED_EFFORTS.has(raw)) effort = "low";
    else if (raw === "medium") effort = "high";
    else if (raw === "xhigh") effort = "max";
    if (!SUPPORTED_EFFORTS.has(effort)) delete body.reasoning_effort;
    else {
      body.reasoning_effort = effort;
      if (DISABLED_EFFORTS.has(raw)) setThinkingType(body, "enabled");
    }
    return;
  }

  if (spec?.toggle && Array.isArray(spec.efforts) && spec.efforts.length) {
    if (DISABLED_EFFORTS.has(raw)) {
      delete body.reasoning_effort;
      setThinkingType(body, "disabled");
      return;
    }
    let effort = raw;
    if (raw === "low" || raw === "medium") effort = "high";
    else if (raw === "xhigh") effort = "max";
    if (effort === "high" || effort === "max") {
      body.reasoning_effort = effort;
      setThinkingType(body, "enabled");
    } else {
      delete body.reasoning_effort;
    }
    return;
  }

  if (spec?.toggle) {
    delete body.reasoning_effort;
    if (DISABLED_EFFORTS.has(raw)) setThinkingType(body, "disabled");
    else if (["low", "medium", "high", "xhigh", "max"].includes(raw)) setThinkingType(body, "enabled");
    return;
  }

  if (DISABLED_EFFORTS.has(raw)) {
    setThinkingType(body, "disabled");
    delete body.reasoning_effort;
  } else if (raw === "medium") {
    body.reasoning_effort = "high";
  } else if (raw === "xhigh") {
    body.reasoning_effort = "max";
  } else if (!SUPPORTED_EFFORTS.has(raw)) {
    delete body.reasoning_effort;
  } else {
    body.reasoning_effort = raw;
  }
}

function addSystemInstruction(messages, instruction) {
  if (!Array.isArray(messages) || !instruction) return;
  const index = messages.findIndex((message) => isObject(message) && message.role === "system");
  if (index < 0) {
    messages.unshift({ role: "system", content: instruction });
    return;
  }
  const message = messages[index];
  if (typeof message.content === "string" && message.content.trim()) {
    messages[index] = { ...message, content: `${message.content}\n\n${instruction}` };
  } else if (Array.isArray(message.content)) {
    messages[index] = { ...message, content: [...message.content, { type: "text", text: instruction }] };
  } else {
    messages[index] = { ...message, content: instruction };
  }
}

function applyResponseFormat(body, spec) {
  const responseFormat = body.response_format;
  if (!isObject(responseFormat)) return;

  if (responseFormat.type === "json_schema") {
    const schema = responseFormat.json_schema?.schema ?? responseFormat.schema;
    if (schema !== undefined) {
      const serialized = typeof schema === "string" ? schema : JSON.stringify(schema);
      const name = responseFormat.json_schema?.name;
      addSystemInstruction(
        body.messages,
        `Return only one valid JSON object${name ? ` for "${name}"` : ""} that conforms to this JSON Schema:\n${serialized}`,
      );
    }
    if (spec && spec.structured !== true) delete body.response_format;
    else body.response_format = { type: "json_object" };
    return;
  }

  if (responseFormat.type === "json_object") {
    if (spec && spec.structured !== true) delete body.response_format;
    return;
  }

  delete body.response_format;
}

function clampSampling(body) {
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    body.temperature = Math.min(1, Math.max(0.01, body.temperature));
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    body.top_p = Math.min(1, Math.max(0, body.top_p));
  }
}

export function mapRequestBody(input) {
  const body = { ...input };
  body.model = canonicalModelID(body.model);
  const spec = specForModel(body.model);

  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((message) => {
      if (!isObject(message)) return message;
      if (message.role !== "developer") return message;
      return { ...message, role: "system" };
    });
  }

  if ("max_completion_tokens" in body) {
    if (!("max_tokens" in body)) body.max_tokens = body.max_completion_tokens;
    delete body.max_completion_tokens;
  }

  if ("thinking" in body) body.thinking = normalizeThinking(body.thinking);

  applyReasoning(body, spec);

  if (body.tool_choice !== undefined && body.tool_choice !== "auto") body.tool_choice = "auto";
  if (typeof body.stop === "string") body.stop = [body.stop];
  applyResponseFormat(body, spec);
  clampSampling(body);

  return body;
}
