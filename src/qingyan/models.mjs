// 清言网页模型目录：内置模型 + 账号实时可用模型（main_chat 场景）。

import {
  CHAT_SPEC,
  DEFAULT_MODEL,
  EFFORT_KEYS,
  MODEL_SPECS,
  NPM,
  REASONING_FIELD,
} from "./constants.mjs";
import { firstNonEmpty, isObject } from "../common.mjs";

const MODEL_BY_ID = new Map(MODEL_SPECS.map((spec) => [spec.id, spec]));

const EFFORT_KEY = Object.freeze({
  "": "low",
  fast: "low",
  low: "low",
  minimal: "low",
  thinking: "high",
  standard: "high",
  medium: "high",
  high: "high",
  deep_thinking: "max",
  deep: "max",
  max: "max",
  xhigh: "max",
});

/** 把接口返回的 reasoning_efforts 归一成 low/high/max 三档（保持顺序）。 */
export function normalizeEfforts(entries) {
  const keys = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isObject(entry)) continue;
    const raw = String(entry.effort ?? "").trim().toLowerCase();
    const rawAm = String(entry.am_effort ?? "").trim().toLowerCase();
    const key = EFFORT_KEY[raw] ?? EFFORT_KEY[rawAm];
    if (key && !keys.includes(key)) keys.push(key);
  }
  return keys.length ? EFFORT_KEYS.filter((key) => keys.includes(key)) : [...EFFORT_KEYS];
}

export function variantsFor(spec) {
  const efforts = Array.isArray(spec.efforts) && spec.efforts.length ? spec.efforts : EFFORT_KEYS;
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]));
}

export function modelConfig(spec) {
  const efforts = Array.isArray(spec.efforts) && spec.efforts.length ? spec.efforts : EFFORT_KEYS;
  const interleaved = { field: REASONING_FIELD };
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description ?? "",
    limit: { context: spec.context, output: spec.output },
    reasoning: true,
    tool_call: spec.tool !== false,
    attachment: false,
    temperature: false,
    structured_output: true,
    modalities: { input: ["text"], output: ["text"] },
    interleaved,
    capabilities: {
      temperature: false,
      reasoning: true,
      attachment: false,
      toolcall: spec.tool !== false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved,
    },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    release_date: spec.release ?? "",
    variants: variantsFor(spec),
    reasoning_options: [{ type: "effort", values: [...efforts] }],
    status: "active",
  };
}

export function providerModel(spec, baseURL) {
  const model = modelConfig(spec);
  return {
    ...model,
    api: { id: spec.id, url: baseURL, npm: NPM },
    cost: { ...model.cost, cache: { read: 0, write: 0 } },
  };
}

export function modelCatalog(baseURL) {
  const out = Object.fromEntries(MODEL_SPECS.map((spec) => [spec.id, modelConfig(spec)]));
  if (baseURL) {
    for (const model of Object.values(out)) {
      model.api = { id: model.id, url: baseURL, npm: NPM };
    }
  }
  return out;
}

export function canonicalModelID(model) {
  const raw = String(model ?? "").trim();
  if (!raw) return DEFAULT_MODEL;
  const bare = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return bare || DEFAULT_MODEL;
}

export function specForModel(model) {
  const id = canonicalModelID(model);
  const known = MODEL_BY_ID.get(id);
  if (known) return known;
  return {
    ...CHAT_SPEC,
    id,
    name: id,
    selectedModel: id,
    live: true,
  };
}

export function sanitizeModelId(selected) {
  return String(selected ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, "-");
}

function liveSpec(row, id, overrides = {}) {
  const selected = String(row.selected_model ?? "").trim();
  const display = String(row.display_name ?? selected).trim();
  return {
    ...CHAT_SPEC,
    id,
    name: `${display}（清言网页）`,
    description: String(row.am_description ?? row.description ?? "").trim(),
    selectedModel: selected,
    efforts: normalizeEfforts(row.reasoning_efforts),
    live: true,
    ...overrides,
  };
}

function sceneDefaultModel(scene) {
  const defaults = isObject(scene?.default) ? scene.default : {};
  return firstNonEmpty(defaults.non_vip, defaults.guest, defaults.vip, defaults.svip);
}

function liveAgentFamily(result, { sceneName, prefix, mode, label, fallbackScene }) {
  const scene = isObject(result?.[sceneName])
    ? result[sceneName]
    : fallbackScene && isObject(result?.[fallbackScene])
      ? result[fallbackScene]
      : null;
  const specs = {};
  if (!scene) return { specs, defaultModel: "" };
  for (const row of Array.isArray(scene.models) ? scene.models : []) {
    if (!isObject(row) || row.chat_switch === false) continue;
    const selected = String(row.selected_model ?? "").trim();
    if (!selected) continue;
    const baseId = sanitizeModelId(selected);
    if (!baseId) continue;
    const id = `${prefix}-${baseId}`;
    const display = String(row.display_name ?? selected).trim();
    const spec = liveSpec(row, id, {
      name: `${display}（${label}）`,
      description: String(row.am_description ?? row.description ?? "").trim(),
      mode,
      scene: isObject(result?.[sceneName]) ? sceneName : fallbackScene,
      networking: true,
    });
    specs[id] = spec;
  }
  return { specs, defaultModel: sceneDefaultModel(scene) };
}

/**
 * 解析 available_models_v2 的 Agent 场景：
 * - agent_model：清言任务（chat_agent）模型，模型 id 前缀 agent-
 * - agentmore：AgentMore 任务（chat_agent）模型，模型 id 前缀 agentmore-
 * - engine：Agent 引擎（engine_agent）模型，复用 agentmore 场景，模型 id 前缀 engine-
 */
export function liveAgentCatalogFromV2(result) {
  const agent = liveAgentFamily(result, {
    sceneName: "agent_model",
    prefix: "agent",
    mode: "chat_agent",
    label: "清言任务",
    fallbackScene: "agentmore",
  });
  const agentmore = liveAgentFamily(result, {
    sceneName: "agentmore",
    prefix: "agentmore",
    mode: "chat_agent",
    label: "清言 AgentMore",
  });
  const engine = liveAgentFamily(result, {
    sceneName: "agentmore",
    prefix: "engine",
    mode: "engine_agent",
    label: "清言 Agent 引擎",
  });
  return {
    agent: agent.specs,
    agentmore: agentmore.specs,
    engine: engine.specs,
    defaults: {
      agent_model: agent.defaultModel,
      agentmore: agentmore.defaultModel,
    },
  };
}

/** 一次解析 v2 的全部可用场景（普通对话 + Agent 任务/AgentMore/引擎）。 */
export function liveCatalogFromV2(result) {
  const main = liveModelsFromV2(result);
  const scenes = liveAgentCatalogFromV2(result);
  return {
    main,
    specs: { ...main, ...scenes.agent, ...scenes.agentmore, ...scenes.engine },
    collections: {
      agent: scenes.agent,
      agentmore: scenes.agentmore,
      engine: scenes.engine,
    },
    defaults: scenes.defaults,
  };
}

/** 用实时场景目录修正内置“自动”模型的默认 selected_model。 */
export function applyLiveDefaults(specs, live) {
  const byId = new Map(specs.map((spec) => [spec.id, spec]));
  const adjust = (specId, collection, sceneKey) => {
    const spec = byId.get(specId);
    if (!spec) return;
    const available = Object.values(collection ?? {})
      .map((item) => item?.selectedModel)
      .filter(Boolean);
    if (!available.length) return;
    const preferred = live?.defaults?.[sceneKey];
    if (preferred && available.includes(preferred)) {
      spec.selectedModel = preferred;
      return;
    }
    if (spec.selectedModel && available.includes(spec.selectedModel)) return;
    spec.selectedModel = available[0];
  };
  adjust("agent", live?.collections?.agent, "agent_model");
  adjust("agentmore", live?.collections?.agentmore, "agentmore");
  adjust("engine", live?.collections?.engine, "agentmore");
  return specs;
}

/**
 * 新版 available_models_v2：main_chat 场景对应 /backend-api/assistant/stream 的
 * 普通对话模型（reasoning_efforts 的 effort 为 "" / thinking / deep_thinking）。
 */
export function liveModelsFromV2(result) {
  const scene = isObject(result?.main_chat) ? result.main_chat : null;
  if (!scene) return {};
  const out = {};
  for (const row of Array.isArray(scene.models) ? scene.models : []) {
    if (!isObject(row) || row.chat_switch === false) continue;
    const selected = String(row.selected_model ?? "").trim();
    if (!selected) continue;
    const id = sanitizeModelId(selected);
    if (!id || id === "chat" || id === "deep") continue;
    out[id] = liveSpec(row, id);
  }
  return out;
}

/** 旧版 available_models（v1）回退解析。 */
export function liveModelsFromV1(result) {
  const out = {};
  for (const row of Array.isArray(result?.models) ? result.models : []) {
    if (!isObject(row) || row.chat_switch === false) continue;
    const selected = String(row.selected_model ?? "").trim();
    if (!selected) continue;
    const id = sanitizeModelId(selected);
    if (!id || id === "chat" || id === "deep") continue;
    out[id] = liveSpec(row, id);
  }
  return out;
}

/**
 * 合并内置模型与账号实时模型：
 * - 保留 chat（自动默认模型）与 deep（深度研究）；
 * - 账号可用的同名模型（glm-5.3 / glm-5.3-flash）更新思考档位与描述；
 * - 账号独有的模型追加进来。
 */
export function mergeModelSpecs(builtinSpecs = MODEL_SPECS, liveSpecs = {}) {
  const order = [];
  const map = new Map();
  for (const spec of builtinSpecs) {
    order.push(spec.id);
    map.set(spec.id, { ...spec });
  }
  const liveList = Array.isArray(liveSpecs) ? liveSpecs : Object.values(liveSpecs ?? {});
  for (const live of liveList) {
    if (!isObject(live) || !live.id || live.id === "chat" || live.id === "deep") continue;
    const existing = map.get(live.id);
    if (existing) {
      if (Array.isArray(live.efforts) && live.efforts.length) existing.efforts = [...live.efforts];
      if (live.description) existing.description = live.description;
      if (live.selectedModel) existing.selectedModel = live.selectedModel;
    } else {
      order.push(live.id);
      map.set(live.id, { ...live });
    }
  }
  return order.map((id) => map.get(id));
}

export function providerModelsFromSpecs(specs, baseURL) {
  return Object.fromEntries(specs.map((spec) => [spec.id, providerModel(spec, baseURL)]));
}
