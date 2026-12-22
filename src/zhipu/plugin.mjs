// 智谱开放平台（zhipuai）插件工厂。

import {
  AUTH_CODES,
  BASE,
  CONSOLE_BASE,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  ICON,
  ID,
  KEYS_URL,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MODEL_SPECS,
  NAME,
  NPM,
  WEBSITE,
} from "./constants.mjs";
import {
  clampNumber,
  collectRawOptions,
  firstDefined,
  formatNumber,
  isAbort,
  isObject,
  normalizeBaseURL,
  sanitizeMessage,
} from "../common.mjs";
import { mapRequestBody, modelCatalog, providerModel } from "./models.mjs";
import {
  classifySignIn,
  errorCode,
  gatewayError,
  handleResponse,
  isChatCompletionsURL,
  readRequest,
  requestHeaders,
  resolveTargetURL,
} from "./gateway.mjs";
import { deriveConsoleBase, readZhipuUsage } from "./quota.mjs";

const OPTION_ALIASES = {
  baseURL: ["baseURL", "baseUrl", "base_url"],
  consoleURL: ["consoleURL", "consoleUrl", "console_url"],
  timeoutMs: ["timeoutMs", "timeout_ms"],
  validateKeyOnLogin: ["validateKeyOnLogin", "validate_key_on_login"],
};

export function normalizeZhipuOptions(raw = {}) {
  const baseURL = normalizeBaseURL(
    firstDefined(raw, OPTION_ALIASES.baseURL),
    "智谱 API 地址",
    BASE,
  );
  const explicitConsole = firstDefined(raw, OPTION_ALIASES.consoleURL);
  const consoleOverride =
    typeof explicitConsole === "string" && explicitConsole.trim()
      ? normalizeBaseURL(explicitConsole, "智谱控制台地址", CONSOLE_BASE)
      : "";
  const timeoutMs = clampNumber(
    firstDefined(raw, OPTION_ALIASES.timeoutMs),
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const validateValue = firstDefined(raw, OPTION_ALIASES.validateKeyOnLogin);
  return {
    baseURL,
    consoleURL: consoleOverride,
    consoleURLExplicit: Boolean(consoleOverride),
    timeoutMs,
    validateKeyOnLogin: validateValue !== false,
  };
}

export function resolveZhipuOptions(input, explicitOptions) {
  return normalizeZhipuOptions(
    collectRawOptions(input, explicitOptions, ID, ["validate_key_on_login"]),
  );
}

export function keyOf(auth) {
  if (!auth || typeof auth !== "object") return "";
  if (typeof auth.key === "string" && auth.key.trim()) return auth.key.trim();
  if (Array.isArray(auth.methods)) {
    for (const method of auth.methods) {
      if (typeof method?.key === "string" && method.key.trim()) return method.key.trim();
    }
  }
  if (typeof auth.metadata?.apiKey === "string" && auth.metadata.apiKey.trim()) {
    return auth.metadata.apiKey.trim();
  }
  if (typeof auth.access === "string" && auth.access.trim()) return auth.access.trim();
  return "";
}

export function extractApiKey(input) {
  if (typeof input === "string") return input.trim();
  if (!isObject(input)) return "";
  return String(
    input.token ?? input.key ?? input.apiKey ?? input.api_key ?? "",
  ).trim();
}

export function apiKeyProblem(key) {
  if (!key) return "API Key 不能为空";
  if (/\s/.test(key)) return "API Key 不能包含空白字符";
  if (key.length > 512) return "API Key 过长";
  return "";
}

export function baseURLOf(auth, options) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const override = metadata.baseURL ?? metadata.apiBaseURL;
  if (typeof override === "string" && override.trim()) {
    return normalizeBaseURL(override, "智谱 API 地址", options.baseURL);
  }
  return options.baseURL;
}

export function consoleURLOf(auth, options) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const override = metadata.consoleURL ?? metadata.console_url;
  if (typeof override === "string" && override.trim()) {
    return normalizeBaseURL(override, "智谱控制台地址", options.consoleURL || CONSOLE_BASE);
  }
  if (options.consoleURLExplicit) return options.consoleURL;
  return deriveConsoleBase("", baseURLOf(auth, options));
}

/**
 * 轻量校验 API Key：只把明确的认证失败（HTTP 401 或业务码 401/1000-1005）
 * 判为无效；网络错误、404 或其他响应视为“无法确认”，不阻塞用户保存。
 */
export async function validateApiKey(
  key,
  { baseURL = BASE, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
) {
  if (typeof fetchImpl !== "function") return { valid: true, unknown: true };
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(`${baseURL}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: controller.signal,
      redirect: "error",
    });
    const text = await response.text().catch(() => "");
    let payload = null;
    try {
      payload = JSON.parse(text);
    } catch {
      // 可能不是 JSON。
    }
    const code = errorCode(payload);
    if (response.status === 401 || (code !== null && AUTH_CODES.has(code))) {
      const said = String(payload?.error?.message ?? payload?.message ?? payload?.msg ?? "").trim();
      return {
        valid: false,
        message: `智谱 API Key 无效或已过期${said ? `：${sanitizeMessage(said, [key], 160)}` : ""}`,
      };
    }
    return { valid: true };
  } catch (error) {
    if (isAbort(error) && signal?.aborted && !timedOut) throw error;
    return { valid: true, unknown: true };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

export function createPlugin(explicitOptions, input) {
  const options = resolveZhipuOptions(input, explicitOptions);
  const configuredBaseURL = options.baseURL;
  const fetchImpl = explicitOptions?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("智谱开放平台插件需要一个 fetch 实现");

  async function send(inputArg, init, key, baseURL) {
    let parsed;
    try {
      parsed = await readRequest(inputArg, init);
    } catch (error) {
      return gatewayError(400, `无法读取请求：${sanitizeMessage(error?.message ?? error, [key])}`, {
        type: "invalid_request_error",
        code: "invalid_request",
      });
    }

    const targetURL = resolveTargetURL(parsed.request.url, baseURL);
    if (!targetURL) {
      return gatewayError(400, "无法解析智谱请求地址", {
        type: "invalid_request_error",
        code: "invalid_url",
      });
    }

    let body = parsed.body;
    if (
      body &&
      isChatCompletionsURL(targetURL) &&
      (parsed.method === "POST" || parsed.method === "PUT" || parsed.method === "PATCH")
    ) {
      try {
        const json = JSON.parse(body);
        if (isObject(json)) body = JSON.stringify(mapRequestBody(json));
      } catch {
        // 非 JSON 请求体原样转发。
      }
    }

    const headers = requestHeaders(parsed.request);
    headers.set("authorization", `Bearer ${key}`);
    if (body && !headers.has("content-type")) headers.set("content-type", "application/json");

    const signal = init?.signal ?? parsed.request.signal;
    let response;
    try {
      response = await fetchImpl(targetURL, {
        method: parsed.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (isAbort(error) || signal?.aborted) throw error;
      return gatewayError(502, `无法连接智谱开放平台：${sanitizeMessage(error?.message ?? error, [key])}`, {
        type: "api_error",
        code: "upstream_unreachable",
      });
    }
    return handleResponse(response);
  }

  return {
    async config(cfg) {
      if (!cfg.provider || typeof cfg.provider !== "object") cfg.provider = {};
      cfg.provider[ID] ??= {
        name: NAME,
        npm: NPM,
        api: configuredBaseURL,
        website: WEBSITE,
        models: modelCatalog(),
      };
    },

    auth: {
      provider: ID,
      icon: ICON,
      keysUrl: KEYS_URL,
      maxConcurrency: 3,
      methods: [
        {
          type: "api",
          label: "智谱开放平台 API Key",
          prompts: [
            {
              type: "password",
              key: "token",
              message: "智谱 API Key",
              placeholder: "在 open.bigmodel.cn 创建 API Key",
              validate: (value) => apiKeyProblem(String(value ?? "").trim()) || undefined,
            },
          ],
          async authorize(inputs, context = {}) {
            const key = extractApiKey(inputs);
            const problem = apiKeyProblem(key);
            if (problem) return { type: "failed", error: problem };
            if (options.validateKeyOnLogin) {
              try {
                const verdict = await validateApiKey(key, {
                  baseURL: configuredBaseURL,
                  fetchImpl,
                  timeoutMs: options.timeoutMs,
                  signal: context?.signal,
                });
                if (!verdict.valid) return { type: "failed", error: verdict.message };
              } catch (error) {
                if (isAbort(error)) return { type: "failed", error: "登录已取消。" };
                // 校验过程自身异常不阻止保存有效 Key。
              }
            }
            return { type: "success", key, metadata: {} };
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        if (!auth) return {};
        const apiKey = keyOf(auth);
        if (!apiKey) return {};
        let baseURL;
        try {
          baseURL = baseURLOf(auth, options);
        } catch (error) {
          return {
            baseURL: configuredBaseURL,
            apiKey,
            async fetch() {
              return gatewayError(400, sanitizeMessage(error?.message ?? error, [apiKey]), {
                type: "invalid_request_error",
                code: "invalid_base_url",
                signIn: "kept",
              });
            },
          };
        }
        return {
          baseURL,
          apiKey,
          async fetch(inputArg, init = {}) {
            const current = await getAuth();
            const currentKey = keyOf(current);
            if (!currentKey) {
              return gatewayError(401, "智谱账号未登录或 API Key 已失效，请重新登录。", {
                type: "authentication_error",
                code: "1001",
                signIn: "expired",
              });
            }
            let currentBaseURL = baseURL;
            try {
              currentBaseURL = baseURLOf(current, options);
            } catch (error) {
              return gatewayError(400, sanitizeMessage(error?.message ?? error, [currentKey]), {
                type: "invalid_request_error",
                code: "invalid_base_url",
                signIn: "kept",
              });
            }
            return send(inputArg, init, currentKey, currentBaseURL);
          },
        };
      },

      async usage(getAuth, _provider, usageOptions = {}) {
        const auth = await getAuth();
        const key = keyOf(auth);
        if (!key) return { windows: [], error: "未登录智谱开放平台", signIn: "expired" };
        let base;
        let consoleURL;
        try {
          base = baseURLOf(auth, options);
          consoleURL = consoleURLOf(auth, options);
        } catch (error) {
          return { windows: [], error: sanitizeMessage(error?.message ?? error, [key], 200), signIn: "kept" };
        }
        try {
          return await readZhipuUsage({
            apiKey: key,
            baseURL: base,
            consoleURL,
            fetchImpl,
            signal: usageOptions?.signal,
            timeoutMs: options.timeoutMs,
          });
        } catch (error) {
          if (isAbort(error)) return { windows: [], error: "额度查询已取消", signIn: "kept" };
          return {
            windows: [],
            error: `读取智谱开放平台额度失败：${sanitizeMessage(error?.message ?? error, [key], 200)}`,
            signIn: "kept",
          };
        }
      },
    },

    provider: {
      id: ID,
      async models(provider, context = {}) {
        const baseURL = normalizeBaseURL(
          provider?.api ?? context?.provider?.api ?? configuredBaseURL,
          "智谱 API 地址",
          configuredBaseURL,
        );
        return Object.fromEntries(MODEL_SPECS.map((spec) => [spec.id, providerModel(spec, baseURL)]));
      },
    },
  };
}

export async function ZhipuPlugin(input, options = {}) {
  return createPlugin(options, input);
}

export const _internal = {
  ID,
  NAME,
  BASE,
  CONSOLE_BASE,
  NPM,
  WEBSITE,
  KEYS_URL,
  DEFAULT_MODEL,
  MODEL_SPECS,
  createPlugin,
  normalizeZhipuOptions,
  resolveZhipuOptions,
  keyOf,
  extractApiKey,
  apiKeyProblem,
  baseURLOf,
  consoleURLOf,
  validateApiKey,
  formatNumber,
  mapRequestBody,
  modelCatalog,
  providerModel,
  resolveTargetURL,
  classifySignIn,
  handleResponse,
  readZhipuUsage,
};
