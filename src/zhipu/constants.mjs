// 智谱开放平台（open.bigmodel.cn）供应商常量与模型目录。

export const ID = "zhipuai";
export const NAME = "智谱开放平台（API 额度）";
export const BASE = "https://open.bigmodel.cn/api/paas/v4";
export const CONSOLE_BASE = "https://open.bigmodel.cn";
export const NPM = "@ai-sdk/openai-compatible";
export const WEBSITE = "https://open.bigmodel.cn/";
export const KEYS_URL = "https://open.bigmodel.cn/usercenter/apikeys";
export const ICON = "https://open.bigmodel.cn/favicon.ico";
export const DEFAULT_MODEL = "glm-5.4";
export const REASONING_FIELD = "reasoning_content";
export const DEFAULT_TIMEOUT_MS = 20_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 120_000;

// 智谱开放平台错误码（HTTP 401 / 业务码）→ 需要重新登录；其余限流/风控保持登录态。
export const AUTH_CODES = new Set([401, 1000, 1001, 1002, 1003, 1004, 1005]);
export const KEEP_CODES = new Set([
  1113,
  1220,
  1302,
  1303,
  1304,
  1305,
  1308,
  1309,
  1310,
  1311,
  1312,
  1313,
  1314,
  1315,
  1316,
  1317,
  1318,
  1319,
  1320,
  1321,
]);

// 模型能力目录。字段：
// - efforts: Magpie 思考档位（low/high/max），会写入 variants 与 reasoning_options
// - toggle: 是否支持 thinking.type = disabled
// - forcedThinking: 强制思考模型（请求里不允许 disabled）
// - structured: 是否支持 response_format = json_object
export const MODEL_SPECS = [
  {
    id: "glm-5.4",
    name: "GLM-5.4",
    context: 1_000_000,
    output: 131_072,
    input: ["text", "image", "video", "pdf"],
    release: "2026-11-23",
    cost: [1.19516, 4.18306, 0.29879],
    efforts: ["low", "high", "max"],
    forcedThinking: true,
    structured: true,
  },
  {
    id: "glm-5.3",
    name: "GLM-5.3",
    context: 1_000_000,
    output: 131_072,
    input: ["text"],
    release: "2026-08-14",
    cost: [1.19516, 4.18306, 0.29879],
    efforts: ["low", "high", "max"],
    forcedThinking: true,
    structured: true,
  },
  {
    id: "glm-5.3-flash",
    name: "GLM-5.3-Flash",
    context: 1_000_000,
    output: 131_072,
    input: ["text", "image", "video", "pdf"],
    release: "2026-08-26",
    cost: [0.11952, 0.41831, 0.03436],
    efforts: ["low", "high", "max"],
    forcedThinking: true,
    structured: true,
  },
  {
    id: "glm-5.3-flashx",
    name: "GLM-5.3-FlashX",
    context: 1_000_000,
    output: 131_072,
    input: ["text", "image", "video", "pdf"],
    release: "2026-09-18",
    cost: [0.29879, 1.04577, 0.08516],
    efforts: ["low", "high", "max"],
    forcedThinking: true,
    structured: true,
  },
  {
    id: "glm-5.3-flashx-legal",
    name: "GLM-5.3-FlashX-Legal",
    context: 1_000_000,
    output: 131_072,
    input: ["text", "image", "video", "pdf"],
    release: "2026-11-02",
    cost: [0.29943, 1.04801, 0.08534],
    efforts: ["low", "high", "max"],
    forcedThinking: true,
    structured: true,
  },
  {
    id: "glm-5.2",
    name: "GLM-5.2",
    context: 1_000_000,
    output: 131_072,
    input: ["text"],
    release: "2026-06-16",
    cost: [1.19516, 4.18306, 0.29879],
    efforts: ["high", "max"],
    toggle: true,
    structured: true,
  },
  {
    id: "glm-5.1",
    name: "GLM-5.1",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2026-04-07",
    cost: [0.89637, 3.58548, 0.19421],
    toggle: true,
    structured: true,
  },
  {
    id: "glm-5",
    name: "GLM-5",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2026-02-12",
    cost: [0.59758, 2.68911, 0.1494],
    toggle: true,
  },
  {
    id: "glm-5v-turbo",
    name: "GLM-5V-Turbo",
    context: 202_752,
    output: 131_072,
    input: ["text", "image", "video", "pdf"],
    release: "2026-04-02",
    cost: [0.74698, 3.28669, 0.17927],
    toggle: true,
  },
  {
    id: "glm-4.7",
    name: "GLM-4.7",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2025-12-22",
    cost: [0.44819, 2.09153, 0.08964],
    toggle: true,
  },
  {
    id: "glm-4.7-flash",
    name: "GLM-4.7-Flash",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2026-01-19",
    cost: [0, 0, 0],
    toggle: true,
  },
  {
    id: "glm-4.7-flashx",
    name: "GLM-4.7-FlashX",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2026-01-19",
    cost: [0.0747, 0.44819, 0.01494],
    toggle: true,
  },
  {
    id: "glm-4.6",
    name: "GLM-4.6",
    context: 202_752,
    output: 131_072,
    input: ["text"],
    release: "2025-09-30",
    cost: [0.6, 2.2, 0.11],
    toggle: true,
  },
  {
    id: "glm-4.6v",
    name: "GLM-4.6V",
    context: 131_072,
    output: 32_768,
    input: ["text", "image", "video"],
    release: "2025-12-08",
    cost: [0.1494, 0.44819, 0.02988],
    toggle: true,
  },
  {
    id: "glm-4.6v-flash",
    name: "GLM-4.6V-Flash",
    context: 131_072,
    output: 32_768,
    input: ["text", "image", "video"],
    release: "2025-12-08",
    cost: [0, 0, 0],
    toggle: true,
  },
  {
    id: "glm-4.5",
    name: "GLM-4.5",
    context: 131_072,
    output: 98_304,
    input: ["text"],
    release: "2025-07-28",
    cost: [0.6, 2.2, 0.11],
    toggle: true,
  },
  {
    id: "glm-4.5-flash",
    name: "GLM-4.5-Flash",
    context: 131_072,
    output: 98_304,
    input: ["text"],
    release: "2025-07-28",
    cost: [0, 0, 0],
    toggle: true,
  },
  {
    id: "glm-4.5-air",
    name: "GLM-4.5-Air",
    context: 131_072,
    output: 98_304,
    input: ["text"],
    release: "2025-07-28",
    cost: [0.11952, 0.89637, 0.0239],
    toggle: true,
  },
  {
    id: "glm-4.5v",
    name: "GLM-4.5V",
    context: 64_000,
    output: 16_384,
    input: ["text", "image", "video"],
    release: "2025-08-11",
    cost: [0.29879, 0.89637, 0.05976],
    toggle: true,
  },
];

export const MODALITY_KEYS = ["text", "image", "audio", "video", "pdf"];
export const SUPPORTED_EFFORTS = new Set(["low", "high", "max"]);
export const DISABLED_EFFORTS = new Set(["none", "minimal", "off", "disabled"]);
