// 开放平台网关：URL 固定、请求头清理、错误分类与响应标记。

import { AUTH_CODES, KEEP_CODES } from "./constants.mjs";
import { jsonResponse } from "../common.mjs";

const ENDPOINTS = [
  "/chat/completions",
  "/models",
  "/embeddings",
  "/images/generations",
  "/audio/speech",
  "/audio/transcriptions",
  "/audio/translations",
  "/responses",
  "/messages",
];

export function endpointSuffix(path) {
  return ENDPOINTS.find((endpoint) => path === endpoint || path.endsWith(endpoint)) ?? "";
}

function urlOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === "string") return input.url;
  return "";
}

export function isChatCompletionsURL(value) {
  try {
    return new URL(value).pathname.replace(/\/+$/, "").endsWith("/chat/completions");
  } catch {
    return false;
  }
}

/**
 * 把宿主/SDK 传入的地址映射到配置的 baseURL：scheme、host 与基础路径只来自
 * baseURL，调用方地址只提供端点后缀与查询串，避免把 Bearer Key 发往外部主机。
 */
export function resolveTargetURL(input, baseURL) {
  let incoming;
  try {
    incoming = new URL(urlOf(input), baseURL);
  } catch {
    return null;
  }

  let path = incoming.pathname.replace(/\/+$/, "");
  const base = new URL(baseURL);
  const basePath = base.pathname.replace(/\/+$/, "");
  if (basePath && (path === basePath || path.startsWith(basePath + "/"))) {
    path = path.slice(basePath.length);
  } else {
    for (const prefix of ["/api/paas/v4", "/api/coding/paas/v4", "/v1"]) {
      if (path === prefix || path.startsWith(prefix + "/")) {
        path = path.slice(prefix.length);
        break;
      }
    }
  }

  const endpoint = endpointSuffix(path);
  if (endpoint) path = endpoint;
  if (!path || path === "/") path = "";
  if (path && !path.startsWith("/")) path = "/" + path;

  const target = new URL(base.href);
  target.pathname = `${basePath}${path}`;
  target.search = incoming.search;
  target.hash = "";
  return target.href;
}

export function errorCode(payload) {
  const raw = payload?.error?.code ?? payload?.code ?? payload?.error?.type;
  const code = Number(raw);
  return Number.isFinite(code) ? code : null;
}

export function classifySignIn(status, payload) {
  const code = errorCode(payload);
  if (status === 401) return "expired";
  if (code !== null && AUTH_CODES.has(code)) return "expired";
  if (code !== null && KEEP_CODES.has(code)) return "kept";
  if (status === 429) return "kept";
  if (status === 403) return "kept";
  return "";
}

export async function handleResponse(response) {
  if (response.ok) return response;

  let text = "";
  try {
    text = await response.text();
  } catch {
    return response;
  }

  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    // 非 JSON 错误正文原样透传。
  }

  const headers = new Headers(response.headers);
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  const signIn = classifySignIn(response.status, payload);
  if (signIn) headers.set("x-magpie-sign-in", signIn);
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function readRequest(input, init) {
  const request = new Request(input, init);
  const method = request.method.toUpperCase();
  let body;
  if (method !== "GET" && method !== "HEAD") body = await request.clone().text();
  return { request, method, body };
}

export function requestHeaders(request) {
  const headers = new Headers(request.headers);
  for (const name of [
    "authorization",
    "x-api-key",
    "api-key",
    "x-goog-api-key",
    "proxy-authorization",
    "cookie",
    "origin",
    "referer",
    "host",
    "content-length",
    "content-encoding",
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
  ]) {
    headers.delete(name);
  }
  for (const key of [...headers.keys()]) {
    if (key.toLowerCase().startsWith("x-magpie-")) headers.delete(key);
  }
  return headers;
}

export function gatewayError(status, message, { type = "api_error", code = "upstream_error", signIn = "" } = {}) {
  const headers = {};
  if (signIn) headers["x-magpie-sign-in"] = signIn;
  return jsonResponse({ error: { message, type, code } }, status, headers);
}
