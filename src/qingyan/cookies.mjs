// 清言网页账号的 Cookie 工具：WAF / 辅助 Cookie 只在内存中维护，
// 业务 Cookie（chatglm_token / chatglm_refresh_token / chatglm_user_id）
// 始终由账号的 OAuth 令牌生成，不接受服务端或粘贴内容覆盖。

import { BUSINESS_COOKIES } from "./constants.mjs";
import { isObject } from "../common.mjs";

export function validCookieScalar(name, value) {
  return (
    /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) &&
    name.length <= 128 &&
    value.length <= 8192 &&
    !/[\r\n;]/.test(value)
  );
}

export function parseCookieHeader(value) {
  const out = {};
  const header = String(value ?? "")
    .trim()
    .replace(/^cookie\s*:\s*/i, "");
  for (const segment of header.split(";")) {
    const index = segment.indexOf("=");
    if (index < 0) continue;
    const key = segment.slice(0, index).trim();
    if (!key) continue;
    out[key] = segment.slice(index + 1).trim();
  }
  return out;
}

/** 把粘贴的整条 Cookie、Cookie JSON、CDP Cookie 数组转成 Cookie Jar 的种子。 */
export function cookieSeedFromInput(value, depth = 0) {
  if (depth > 3 || value === null || value === undefined) return "";
  if (Array.isArray(value)) {
    return value
      .filter((item) => isObject(item) && typeof item.name === "string" && item.value !== undefined && item.value !== null)
      .map((item) => `${item.name.trim()}=${String(item.value).trim()}`)
      .filter((pair) => !pair.startsWith("="))
      .join("; ");
  }
  if (isObject(value)) {
    const seed = value.cookies ?? value.cookie ?? value.raw;
    if (seed !== undefined) return cookieSeedFromInput(seed, depth + 1);
    return Object.entries(value)
      .filter(([name, entry]) => name && entry !== undefined && entry !== null && typeof entry !== "object")
      .map(([name, entry]) => `${name}=${String(entry)}`)
      .join("; ");
  }
  const raw = String(value).trim().replace(/^cookie\s*:\s*/i, "");
  if (!raw) return "";
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const json = JSON.parse(raw);
      if (Array.isArray(json) || isObject(json)) return cookieSeedFromInput(json, depth + 1);
    } catch {
      // 按普通 Cookie 头处理。
    }
  }
  return raw.includes("=") ? raw : "";
}

export function createCookieJar(options = {}) {
  const values = new Map();
  const seed =
    isObject(options) && !Array.isArray(options) ? options.seed ?? options.cookies ?? "" : options;

  const remember = (nameValue, rawValue) => {
    const name = String(nameValue ?? "").trim();
    const value = String(rawValue ?? "").trim();
    if (!name || !value || BUSINESS_COOKIES.has(name) || !validCookieScalar(name, value)) return;
    if (values.has(name)) values.delete(name);
    values.set(name, value);
    while (values.size > 64) values.delete(values.keys().next().value);
  };

  if (typeof seed === "string" && seed.trim()) {
    for (const [name, value] of Object.entries(parseCookieHeader(seed))) remember(name, value);
  } else if (Array.isArray(seed)) {
    for (const item of seed) {
      if (!isObject(item) || typeof item.name !== "string") continue;
      if (item.value === undefined || item.value === null) continue;
      remember(item.name, item.value);
    }
  } else if (isObject(seed)) {
    for (const [name, value] of Object.entries(seed)) remember(name, value);
  }

  const absorb = (response) => {
    const headers = response?.headers;
    let lines = [];
    if (typeof headers?.getSetCookie === "function") {
      try {
        lines = headers.getSetCookie();
      } catch {
        lines = [];
      }
    } else if (typeof headers?.get === "function") {
      const raw = headers.get("set-cookie");
      if (raw) lines = [raw];
    }
    for (const line of Array.isArray(lines) ? lines : []) {
      const segments = String(line).split(";");
      const pair = segments.shift() ?? "";
      const index = pair.indexOf("=");
      if (index <= 0) continue;
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!name || BUSINESS_COOKIES.has(name) || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || name.length > 128) {
        continue;
      }
      let expired = false;
      for (const segment of segments) {
        const text = segment.trim();
        const at = text.indexOf("=");
        if (at <= 0) continue;
        const attribute = text.slice(0, at).trim().toLowerCase();
        const attributeValue = text.slice(at + 1).trim();
        if (attribute === "max-age" && Number(attributeValue) <= 0) expired = true;
        if (attribute === "expires") {
          const time = Date.parse(attributeValue);
          if (Number.isFinite(time) && time <= Date.now()) expired = true;
        }
      }
      if (expired || !value) values.delete(name);
      else if (validCookieScalar(name, value)) remember(name, value);
    }
  };

  return {
    absorb,
    header(input = {}) {
      const source = isObject(input) ? input : {};
      const accessToken = String(source.accessToken ?? source.access ?? "").trim();
      const refreshToken = String(source.refreshToken ?? source.refresh ?? "").trim();
      const userId = String(source.userId ?? source.uid ?? "").trim();
      const cookies = new Map(values);
      if (refreshToken && validCookieScalar("chatglm_refresh_token", refreshToken)) {
        cookies.set("chatglm_refresh_token", refreshToken);
      }
      if (accessToken && validCookieScalar("chatglm_token", accessToken)) {
        cookies.set("chatglm_token", accessToken);
      }
      if (userId && validCookieScalar("chatglm_user_id", userId)) {
        cookies.set("chatglm_user_id", userId);
      }
      return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    },
  };
}

/**
 * 从 CDP/浏览器导出的 Cookie 数组中筛选适用于 baseURL 主机的 Cookie：
 * 丢弃已过期、空值、非法名称/值和非本域 Cookie；同名 Cookie 更具体域名/更长路径优先。
 */
export function cookiesForHost(cookies, baseURL, { now = Date.now() } = {}) {
  let host = "";
  try {
    host = new URL(baseURL).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!host) return [];
  const applicable = (Array.isArray(cookies) ? cookies : []).filter((cookie) => {
    if (!isObject(cookie)) return false;
    const name = typeof cookie.name === "string" ? cookie.name.trim() : "";
    const value = typeof cookie.value === "string" ? cookie.value : "";
    if (!name || /[\s;=,]/.test(name) || !value || /[\r\n;]/.test(value)) return false;
    const domain = String(cookie.domain ?? "").replace(/^\./, "").trim().toLowerCase();
    if (!domain) return false;
    if (!(host === domain || host.endsWith(`.${domain}`))) return false;
    const expires = Number(cookie.expires);
    if (Number.isFinite(expires) && expires > 0 && expires * 1000 <= now) return false;
    return true;
  });
  const exactHost = (cookie) => {
    const raw = String(cookie.domain ?? "").trim().toLowerCase();
    return raw === host ? 1 : 0;
  };
  applicable.sort((a, b) => {
    const exactDelta = exactHost(b) - exactHost(a);
    if (exactDelta !== 0) return exactDelta;
    const domainA = String(a.domain ?? "").replace(/^\./, "").length;
    const domainB = String(b.domain ?? "").replace(/^\./, "").length;
    if (domainA !== domainB) return domainB - domainA;
    return String(b.path ?? "/").length - String(a.path ?? "/").length;
  });
  const seen = new Set();
  const out = [];
  for (const cookie of applicable) {
    const name = cookie.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(cookie);
  }
  return out;
}
