// 共享的小工具：对象判断、URL 校验、JWT 解码、脱敏与选项合并。
// 不依赖任何第三方包，可在 Node.js ≥ 20 与 Bun 中运行。

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return "";
}

export function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function percentOf(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  const direct = Number(text.endsWith("%") ? text.slice(0, -1) : text);
  if (!Number.isFinite(direct)) return null;
  return Math.max(0, Math.min(100, direct));
}

export function formatNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0";
  return Number.isInteger(number) ? String(number) : String(Math.round(number * 100) / 100);
}

export function isLoopbackHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/**
 * 规范化 API/网页基地址：必须是 https（本机回环允许 http），不能带账号密码、
 * 查询串或片段；结尾斜杠去掉。
 */
export function normalizeBaseURL(value, label = "接口地址", fallback = "") {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    const fallbackRaw = typeof fallback === "string" && fallback.trim() ? fallback.trim() : "";
    if (!fallbackRaw) throw new Error(`${label}不能为空`);
    if (fallbackRaw === value) throw new Error(`${label}不能为空`);
    return normalizeBaseURL(fallbackRaw, label, "");
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label}不是有效的 URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error(`${label}必须使用 https（本机回环测试地址除外）`);
  }
  if (url.username || url.password) throw new Error(`${label}不能包含账号或密码`);
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href.replace(/\/+$/, "");
}

/** 读取 JWT 的 payload 部分；不是 JWT 或解码失败时返回 {}。 */
export function jwtPayload(token) {
  try {
    const parts = String(token ?? "").split(".");
    if (parts.length < 2 || !parts[1]) return {};
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function isAbort(error) {
  return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

export function abortError(reason) {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("请求已取消");
  error.name = "AbortError";
  return error;
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal.reason));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * 把多个 AbortSignal 合成一个；任意一个 abort 都会触发结果信号。
 * 不依赖 AbortSignal.any，兼容旧版 Node / Bun。
 */
export function linkSignals(...signals) {
  const list = signals.filter((signal) => signal && typeof signal.addEventListener === "function");
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (list.some((signal) => signal.aborted)) {
    const controller = new AbortController();
    controller.abort(list.find((signal) => signal.aborted)?.reason);
    return controller.signal;
  }
  const controller = new AbortController();
  const listeners = [];
  for (const signal of list) {
    const onAbort = () => {
      for (const [other, fn] of listeners) other.removeEventListener("abort", fn);
      if (!controller.signal.aborted) controller.abort(signal.reason);
    };
    listeners.push([signal, onAbort]);
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

const SECRET_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9._-]{8,}\b/g, "[redacted]"],
];

/** 去掉错误消息里的令牌、Cookie 值与 API Key，并截断到 limit 字符。 */
export function sanitizeMessage(value, secrets = [], limit = 500) {
  let text = String(value ?? "");
  for (const secret of Array.isArray(secrets) ? secrets : [secrets]) {
    const raw = typeof secret === "string" ? secret.trim() : "";
    if (raw.length >= 6) text = text.split(raw).join("[redacted]");
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(/[\r\n]+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, Math.max(0, limit - 1))}…` : text;
}

/** 读取 Magpie / OpenCode 传入的插件选项（兼容多种宿主形态）。 */
export function collectRawOptions(input, explicitOptions, id, toggleKeys = []) {
  const raw = {};
  const magpie = input?.magpie;
  for (const source of [magpie?.options, magpie?.option]) {
    if (isObject(source)) Object.assign(raw, source);
  }
  if (typeof magpie?.options === "function") {
    try {
      const all = magpie.options(id);
      if (isObject(all)) Object.assign(raw, all);
    } catch {
      // 宿主实现不同，忽略。
    }
  }
  if (typeof magpie?.option === "function") {
    for (const key of toggleKeys) {
      try {
        const value = magpie.option(id, key);
        if (typeof value === "boolean") raw[key] = value;
      } catch {
        // 忽略。
      }
    }
    try {
      const all = magpie.option(id);
      if (isObject(all)) Object.assign(raw, all);
    } catch {
      // 忽略。
    }
  }
  if (isObject(explicitOptions)) Object.assign(raw, explicitOptions);
  return raw;
}

export function firstDefined(raw, names) {
  for (const name of names) {
    if (raw && raw[name] !== undefined && raw[name] !== null) return raw[name];
  }
  return undefined;
}

export function toNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function clampNumber(value, min, max, fallback) {
  const number = toNumber(value);
  if (number === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
