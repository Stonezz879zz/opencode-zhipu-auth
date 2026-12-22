// 清言网页接口的信封请求、错误分类与统一错误类型。

import {
  AUTH_CODES,
  DEFAULT_TIMEOUT_MS,
  RATE_CODES,
} from "./constants.mjs";
import { abortError, isAbort, isObject, sanitizeMessage } from "../common.mjs";
import { createCookieJar } from "./cookies.mjs";
import { webHeaders } from "./sign.mjs";

export class QingyanError extends Error {
  constructor(message, { kind = "upstream", status = 502, code = "upstream_error", signIn = "", cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "QingyanError";
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.signIn = signIn;
  }
}

export function messageOf(payload) {
  if (typeof payload === "string") return payload.trim();
  return String(
    payload?.message ??
      payload?.msg ??
      payload?.err_msg ??
      payload?.error?.message ??
      payload?.error?.msg ??
      payload?.error?.err_msg ??
      payload?.last_error?.err_msg ??
      payload?.last_error?.message ??
      (typeof payload?.error === "string" ? payload.error : "") ??
      "",
  ).trim();
}

export function businessCode(payload) {
  const value =
    payload?.status ??
    payload?.code ??
    payload?.error_code ??
    payload?.error?.code ??
    payload?.error?.error_code ??
    payload?.last_error?.error_code ??
    payload?.last_error?.code ??
    0;
  const code = Number(value);
  return Number.isFinite(code) ? code : 0;
}

export function envelopeFailed(payload) {
  if (!isObject(payload)) return false;
  const keys = ["status", "code", "error_code"];
  if (keys.some((key) => payload[key] !== undefined && payload[key] !== null && payload[key] !== "")) {
    const code = businessCode(payload);
    return code !== 0 && code !== 200;
  }
  const nested = payload.error ?? payload.last_error;
  if (isObject(nested)) {
    if (nested.code !== undefined || nested.error_code !== undefined || nested.status !== undefined) {
      const code = businessCode(payload);
      return code !== 0 && code !== 200;
    }
    return Object.keys(nested).length > 0;
  }
  return typeof nested === "string" ? nested.trim().length > 0 : Boolean(nested);
}

function rateLimitError(message, code) {
  return new QingyanError(`清言暂时拒绝了请求：${message}`, {
    kind: "rate_limit",
    status: 429,
    code: code === 40012 ? "risk_control" : "rate_limited",
    signIn: "kept",
  });
}

function clientHint(code, status, message) {
  if (code === 40001 || code === 40004) {
    return `${message || `bad request(${code})`}（请求签名或设备标识未通过校验，请重新登录清言账号）`;
  }
  return message || `清言返回错误（status=${code || status}）`;
}

/**
 * 把清言业务信封/HTTP 状态转成 QingyanError。
 * - 刷新登录态的请求（authKind="refresh"）：HTTP 400/401/403 与业务码 40012/40102/40103
 *   都视为刷新令牌被拒绝 → signIn: "expired"；
 * - 普通访问请求：401/40102/40103 作为裸 401（signIn 为空），交给 loader 续期重放；
 * - 40012 / 429 作为限流风控（429 + kept）；
 * - 403 非认证失败保持 502（不标记登录失效）。
 */
export function envelopeError(payload, status = 200, { authKind = "access" } = {}) {
  const code = businessCode(payload);
  const rawMessage = messageOf(payload);
  const httpStatus = Number(status) || 0;

  if (authKind === "refresh") {
    if (httpStatus === 429) return rateLimitError(rawMessage || `HTTP 429`, code);
    const rejected =
      httpStatus === 400 ||
      httpStatus === 401 ||
      httpStatus === 403 ||
      AUTH_CODES.has(code) ||
      code === 40012 ||
      code === 40001 ||
      code === 40004;
    if (rejected) {
      return new QingyanError(`清言登录态已失效，请重新登录。${rawMessage ? `（${rawMessage}）` : ""}`, {
        kind: "auth",
        status: 401,
        code: "sign_in_rejected",
        signIn: "expired",
      });
    }
  } else {
    if (code === -1001 || code === 10040) {
      return new QingyanError(`清言积分不足：${rawMessage || "剩余积分不足"}`, {
        kind: "quota",
        status: 402,
        code: "insufficient_credits",
        signIn: "kept",
      });
    }
    if (code === 10062) {
      return new QingyanError(`清言正在排队：${rawMessage || "高峰期排队中"}`, {
        kind: "rate_limit",
        status: 429,
        code: "queued",
        signIn: "kept",
      });
    }
    if (code === 10063) {
      return new QingyanError(`清言模型访问受限：${rawMessage || "当前模型访问受限"}`, {
        kind: "forbidden",
        status: 403,
        code: "model_access_limited",
        signIn: "kept",
      });
    }
    if (code === -1010) {
      return new QingyanError(`清言会员额度受限：${rawMessage || "会员额度不足"}`, {
        kind: "forbidden",
        status: 403,
        code: "vip_limit",
        signIn: "kept",
      });
    }
    if (code === -1009) {
      return new QingyanError(`清言任务数超限：${rawMessage || "运行中的任务数超过限制"}`, {
        kind: "rate_limit",
        status: 429,
        code: "task_limit",
        signIn: "kept",
      });
    }
    const rateLimited = RATE_CODES.has(httpStatus) || RATE_CODES.has(code);
    if (rateLimited) return rateLimitError(clientHint(code, httpStatus, rawMessage), code);

    const authFailed = httpStatus === 401 || AUTH_CODES.has(code);
    if (authFailed) {
      return new QingyanError(`清言登录态已失效：${rawMessage || `unauthorized (${code || httpStatus})`}`, {
        kind: "auth",
        status: 401,
        code: "sign_in_expired",
        signIn: "",
      });
    }

    if (httpStatus === 403) {
      return new QingyanError(`清言拒绝了请求（HTTP 403）：${rawMessage || "风控或无权访问"}`, {
        kind: "upstream",
        status: 502,
        code: "upstream_forbidden",
      });
    }

    if (httpStatus >= 400 && httpStatus < 500) {
      return new QingyanError(clientHint(code, httpStatus, rawMessage), {
        kind: "invalid",
        status: httpStatus,
        code: code ? `qingyan_${code}` : `http_${httpStatus}`,
      });
    }
  }

  return new QingyanError(clientHint(code, httpStatus, rawMessage || `HTTP ${httpStatus}`), {
    kind: "upstream",
    status: 502,
    code: code ? `qingyan_${code}` : "upstream_error",
  });
}

export async function responsePayload(response) {
  const text = await response.text().catch(() => "");
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // 非 JSON 响应保留文本用于报错。
  }
  return { text, payload };
}

function looksLikeHtml(text) {
  return /<!doctype html|<html[\s>]|aliyun_waf|acw_sc__v2/i.test(String(text ?? "").slice(0, 600));
}

export async function requestEnvelope(path, options = {}) {
  const {
    method = "GET",
    token = "",
    body,
    query,
    signal,
    fetchImpl = globalThis.fetch,
    accept = "application/json, text/plain, */*",
    deviceId = "",
    cookieJar,
    cookies = {},
    contentType = "",
    baseURL,
    authKind = "access",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    now,
  } = options;
  if (typeof fetchImpl !== "function") throw new Error("智谱清言网页版插件需要一个 fetch 实现");
  if (!baseURL) throw new Error("智谱清言网页版插件缺少接口地址");

  const url = new URL(path, `${baseURL}/`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
  }
  const cookie = cookieJar?.header ? cookieJar.header(cookies) : createCookieJar().header(cookies);
  const headers = webHeaders({
    baseURL,
    token,
    accept,
    deviceId,
    cookie,
    contentType: body !== undefined ? contentType || "application/json;charset=UTF-8" : contentType,
    now,
  });

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error("timeout"));
        }, timeoutMs)
      : null;
  timer?.unref?.();

  let response;
  try {
    response = await fetchImpl(url.href, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
      redirect: "error",
    });
  } catch (error) {
    if (signal?.aborted) throw abortError(signal.reason);
    if (timedOut) {
      throw new QingyanError(`请求智谱清言超时（${Math.round(timeoutMs / 1000)} 秒）。`, {
        kind: "transport",
        status: 502,
        code: "timeout",
        cause: error,
      });
    }
    if (isAbort(error)) throw error;
    throw new QingyanError(`无法连接智谱清言：${sanitizeMessage(error?.message ?? error, [token], 300)}`, {
      kind: "transport",
      status: 502,
      code: "upstream_unreachable",
      cause: error,
    });
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }

  cookieJar?.absorb?.(response);
  const { text, payload } = await responsePayload(response);
  if (!response.ok) {
    if (payload) throw envelopeError(payload, response.status, { authKind });
    if (response.status === 429) {
      throw rateLimitError(`HTTP 429${text ? `：${sanitizeMessage(text, [token], 200)}` : ""}`, 429);
    }
    if (authKind === "refresh" && [400, 401, 403].includes(response.status)) {
      throw new QingyanError(`清言登录态已失效，请重新登录。（HTTP ${response.status}）`, {
        kind: "auth",
        status: 401,
        code: "sign_in_rejected",
        signIn: "expired",
      });
    }
    const authRejected = response.status === 401;
    throw new QingyanError(
      `清言接口返回 HTTP ${response.status}${text ? `：${sanitizeMessage(text, [token], 260)}` : "（没有响应体）"}`,
      {
        kind: authRejected ? "auth" : "upstream",
        status: authRejected ? 401 : 502,
        code: authRejected ? "sign_in_expired" : "upstream_error",
        signIn: "",
      },
    );
  }
  if (!payload || typeof payload !== "object") {
    const hint = looksLikeHtml(text)
      ? "清言返回了验证页面（可能是 WAF/风控），请稍后重试或重新登录。"
      : `清言接口返回了非 JSON 内容：${sanitizeMessage(text, [token], 180) || "空响应"}`;
    throw new QingyanError(hint, {
      kind: "protocol",
      status: 502,
      code: "invalid_response",
    });
  }
  if (envelopeFailed(payload)) {
    throw envelopeError(payload, response.status, { authKind });
  }
  return payload.result ?? {};
}
