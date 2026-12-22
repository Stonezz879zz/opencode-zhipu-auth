// 智谱清言网页版（chatglm.cn）供应商常量。

export const ID = "zhipu-qingyan";
export const NAME = "智谱清言（网页版 · 积分）";
export const BASE = "https://chatglm.cn";
export const NPM = "@ai-sdk/openai-compatible";
export const WEBSITE = "https://chatglm.cn/";
export const ICON = "https://chatglm.cn/favicon.ico";
export const DEFAULT_MODEL = "chat";
export const DEFAULT_ASSISTANT_ID = "65940acff94777010aa6b796";
export const REASONING_FIELD = "reasoning_content";
export const SIGN_SECRET = "8a1317a7468aa3ad86e997d08f3f31cb";
export const DEFAULT_TIMEOUT_MS = 20_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 120_000;
export const DEFAULT_BROWSER_LOGIN_TIMEOUT_MS = 300_000;
export const MIN_BROWSER_LOGIN_TIMEOUT_MS = 30_000;
export const MAX_BROWSER_LOGIN_TIMEOUT_MS = 900_000;
export const DEFAULT_BROWSER_POLL_MS = 1_000;
export const MIN_BROWSER_POLL_MS = 250;
export const MAX_BROWSER_POLL_MS = 10_000;
export const DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS = 15_000;
export const BROWSER_RETRY_MS = 5_000;
export const TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
export const REFRESH_LEAD_MS = 10 * 60 * 1000;
export const MAX_TOOL_PROMPT_CHARS = 20_000;
export const MAX_PROMPT_CHARS = 1_500_000;

export const AUTH_CODES = new Set([401, 40102, 40103]);
export const RATE_CODES = new Set([40012, 429]);
export const BUSINESS_COOKIES = new Set(["chatglm_token", "chatglm_refresh_token", "chatglm_user_id"]);

export const WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

export const WEB_CLIENT_HEADERS = Object.freeze({
  "Accept-Language": "zh-CN",
  "App-Name": "chatglm",
  "X-App-Platform": "pc",
  "X-App-Version": "0.0.1",
});

export const ENDPOINTS = Object.freeze({
  refresh: "/chatglm/user-api/user/refresh",
  userInfo: "/chatglm/user-api/user/info",
  modelsV2: "/chatglm/agent-api/operation/detail?tag=available_models_v2",
  modelsV1: "/chatglm/agent-api/operation/detail?tag=available_models",
  chatStream: "/chatglm/backend-api/assistant/stream",
  agentChatStream: "/chatglm/agent-api/chat/stream",
  agentEngineStream: "/chatglm/mainchat-api/engine/stream",
  agentConversationDelete: "/chatglm/agent-api/conversation/delete",
  deleteConversations: "/chatglm/mainchat-api/conversation/bulk_delete",
  checkin: "/chatglm/member-api/member/daily_login_score",
});

export const EFFORT_KEYS = ["low", "high", "max"];
export const WEB_EFFORT_FOR = Object.freeze({
  low: "",
  high: "thinking",
  max: "deep_thinking",
});

export const CHAT_SPEC = {
  id: "chat",
  name: "清言网页 · 自动（积分）",
  description: "使用账号默认的清言模型；消耗网页版积分，不消耗开放平台 API 额度",
  selectedModel: "",
  chatMode: "",
  mode: "assistant",
  scene: "main_chat",
  context: 128_000,
  output: 8_192,
  tool: true,
  networking: false,
  efforts: ["low", "high", "max"],
};

const AGENT_TASK_SPEC = {
  ...CHAT_SPEC,
  description: "清言任务模式（chat_agent）：由清言云端 Agent 执行任务与内置工具，消耗网页版积分",
  mode: "chat_agent",
  scene: "agent_model",
  networking: true,
  selectedModel: "glm-5.3-flash",
};

const AGENT_MORE_SPEC = {
  ...AGENT_TASK_SPEC,
  description: "清言 AgentMore 任务模式（chat_agent + agentmore 场景）：适合项目/AgentMore 任务，消耗网页版积分",
  scene: "agentmore",
};

const AGENT_ENGINE_SPEC = {
  ...AGENT_TASK_SPEC,
  description: "清言 Agent 引擎模式（engine_agent + agentmore 场景）：走 /mainchat-api/engine/stream，消耗网页版积分",
  mode: "engine_agent",
  scene: "agentmore",
};

export const MODEL_SPECS = [
  CHAT_SPEC,
  {
    ...CHAT_SPEC,
    id: "glm-5.3-flash",
    name: "GLM-5.3-Flash（清言网页）",
    description: "清言网页的快速模型，积分消耗较低",
    selectedModel: "glm-5.3-flash",
  },
  {
    ...CHAT_SPEC,
    id: "glm-5.3",
    name: "GLM-5.3（清言网页）",
    description: "清言网页的 GLM-5.3 模型",
    selectedModel: "glm-5.3",
  },
  {
    ...CHAT_SPEC,
    id: "deep",
    name: "清言网页 · 深度研究",
    description: "清言的深度研究模式；它会自行联网规划，不适合需要本地工具调用的 Agent 任务",
    context: 128_000,
    output: 16_384,
    tool: false,
    networking: true,
    chatMode: "deep_research",
  },
  {
    ...AGENT_TASK_SPEC,
    id: "agent",
    name: "清言任务 · 自动（积分）",
  },
  {
    ...AGENT_TASK_SPEC,
    id: "agent-glm-5.3-flash",
    name: "GLM-5.3-Flash（清言任务）",
    description: "清言任务模式下的 GLM-5.3-Flash，消耗网页版积分",
    selectedModel: "glm-5.3-flash",
  },
  {
    ...AGENT_TASK_SPEC,
    id: "agent-glm-5.3",
    name: "GLM-5.3（清言任务）",
    description: "清言任务模式下的 GLM-5.3，消耗网页版积分",
    selectedModel: "glm-5.3",
  },
  {
    ...AGENT_MORE_SPEC,
    id: "agentmore",
    name: "清言 AgentMore · 自动（积分）",
  },
  {
    ...AGENT_MORE_SPEC,
    id: "agentmore-glm-5.3-flash",
    name: "GLM-5.3-Flash（清言 AgentMore）",
    description: "清言 AgentMore 任务模式下的 GLM-5.3-Flash，消耗网页版积分",
    selectedModel: "glm-5.3-flash",
  },
  {
    ...AGENT_MORE_SPEC,
    id: "agentmore-glm-5.3",
    name: "GLM-5.3（清言 AgentMore）",
    description: "清言 AgentMore 任务模式下的 GLM-5.3，消耗网页版积分",
    selectedModel: "glm-5.3",
  },
  {
    ...AGENT_ENGINE_SPEC,
    id: "engine",
    name: "清言 Agent 引擎 · 自动（积分）",
  },
  {
    ...AGENT_ENGINE_SPEC,
    id: "engine-glm-5.3-flash",
    name: "GLM-5.3-Flash（清言 Agent 引擎）",
    description: "清言 Agent 引擎模式下的 GLM-5.3-Flash，消耗网页版积分",
    selectedModel: "glm-5.3-flash",
  },
  {
    ...AGENT_ENGINE_SPEC,
    id: "engine-glm-5.3",
    name: "GLM-5.3（清言 Agent 引擎）",
    description: "清言 Agent 引擎模式下的 GLM-5.3，消耗网页版积分",
    selectedModel: "glm-5.3",
  },
];

export const DEFAULT_OPTIONS = Object.freeze({
  useLiveModels: true,
  autoDeleteConversations: true,
});
