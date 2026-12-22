// 清言网页对话网关：上游调用、OpenAI 流式/非流式转换与错误响应。

import {
  DEFAULT_ASSISTANT_ID,
  DEFAULT_MODEL,
  ENDPOINTS,
} from "./constants.mjs";
import { isAbort, isObject, jsonResponse, jwtPayload, sanitizeMessage, sseData } from "../common.mjs";
import { envelopeError, envelopeFailed, QingyanError, responsePayload, requestEnvelope } from "./http.mjs";
import { modelCatalog, specForModel } from "./models.mjs";
import { isAgentMode, mapChatRequest } from "./prompt.mjs";
import { normalizeDeviceId, resolveDeviceId, webHeaders } from "./sign.mjs";
import { collectChat, completionId, openAIStream, splitToolEnvelope, streamChatEvents, usageOf } from "./stream.mjs";

export function modelList(models) {
  return {
    object: "list",
    data: Object.entries(models).map(([id, model]) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "zhipu-qingyan",
      name: model.name,
    })),
  };
}

export function errorResponse(error) {
  if (isAbort(error)) throw error;
  const kind = error instanceof QingyanError ? error.kind : "upstream";
  const status =
    kind === "auth"
      ? 401
      : kind === "quota"
        ? 402
        : kind === "forbidden"
          ? 403
          : kind === "rate_limit"
            ? 429
            : kind === "invalid"
              ? error?.status >= 400 && error.status < 500
                ? error.status
                : 400
              : 502;
  const headers = {};
  const signIn = ["expired", "kept", "renewed"].includes(error?.signIn) ? error.signIn : "";
  if (signIn) headers["x-magpie-sign-in"] = signIn;
  return jsonResponse(
    {
      error: {
        message: sanitizeMessage(error?.message ?? error, [], 500),
        type:
          kind === "auth"
            ? "authentication_error"
            : kind === "quota"
              ? "insufficient_quota"
              : kind === "forbidden"
                ? "permission_error"
                : kind === "rate_limit"
                  ? "rate_limit_error"
                  : kind === "invalid"
                    ? "invalid_request_error"
                    : "api_error",
        code: error?.code ?? "upstream_error",
      },
    },
    status,
    headers,
  );
}

export function authDeviceId(auth) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const accessClaims = jwtPayload(auth?.access);
  const refreshClaims = jwtPayload(auth?.refresh);
  return (
    normalizeDeviceId(metadata.deviceId) ||
    normalizeDeviceId(auth?.deviceId) ||
    normalizeDeviceId(accessClaims.device_id) ||
    normalizeDeviceId(refreshClaims.device_id) ||
    ""
  );
}

export function authUserId(auth) {
  const metadata = isObject(auth?.metadata) ? auth.metadata : {};
  const accessClaims = jwtPayload(auth?.access);
  const refreshClaims = jwtPayload(auth?.refresh);
  for (const value of [auth?.uid, metadata.uid, accessClaims.uid, refreshClaims.uid]) {
    const text = String(value ?? "").trim();
    if (text) return text;
  }
  return "";
}

export async function deleteConversation(conversationId, active, ctx = {}) {
  if (!conversationId) return false;
  const cookies = {
    accessToken: active?.access,
    refreshToken: active?.refresh,
    userId: ctx.userId ?? active?.uid,
  };
  if (ctx.agent) {
    try {
      await requestEnvelope(ENDPOINTS.agentConversationDelete, {
        method: "DELETE",
        token: active?.access,
        body: { conversation_ids: [conversationId] },
        fetchImpl: ctx.fetchImpl,
        deviceId: ctx.deviceId,
        cookieJar: ctx.cookieJar,
        cookies,
        baseURL: ctx.baseURL,
        timeoutMs: 10_000,
      });
      return true;
    } catch {
      // Agent 会话删除失败时回退通用 bulk_delete，尽力清理。
    }
  }
  try {
    await requestEnvelope(ENDPOINTS.deleteConversations, {
      method: "POST",
      token: active?.access,
      body: { conversation_ids: [conversationId], assistant_id: DEFAULT_ASSISTANT_ID },
      fetchImpl: ctx.fetchImpl,
      deviceId: ctx.deviceId,
      cookieJar: ctx.cookieJar,
      cookies,
      baseURL: ctx.baseURL,
      timeoutMs: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function upstreamChat(input, ctx = {}) {
  const {
    accessToken,
    refreshToken,
    userId,
    fetchImpl = globalThis.fetch,
    baseURL,
    deviceId,
    cookieJar,
    signal,
  } = ctx;
  const spec = specForModel(input.model);
  const body = mapChatRequest(input, spec);
  const cookies = cookieJar?.header
    ? cookieJar.header({ accessToken, refreshToken, userId })
    : "";
  const headers = webHeaders({
    baseURL,
    token: accessToken,
    accept: "text/event-stream",
    deviceId,
    cookie: cookies,
    contentType: "application/json;charset=UTF-8",
  });
  const streamPath =
    spec.mode === "chat_agent"
      ? ENDPOINTS.agentChatStream
      : spec.mode === "engine_agent"
        ? ENDPOINTS.agentEngineStream
        : ENDPOINTS.chatStream;
  let response;
  try {
    response = await fetchImpl(`${baseURL}${streamPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
      redirect: "error",
    });
  } catch (error) {
    if (isAbort(error) || signal?.aborted) throw error;
    throw new QingyanError(
      `无法连接智谱清言：${sanitizeMessage(error?.message ?? error, [accessToken, refreshToken], 300)}`,
      {
        kind: "transport",
        status: 502,
        code: "upstream_unreachable",
        cause: error,
      },
    );
  }

  cookieJar?.absorb?.(response);
  const contentType = String(response.headers.get("content-type") ?? "");
  const isEventStream = contentType.toLowerCase().includes("text/event-stream");
  if (!response.ok || !isEventStream) {
    const { text, payload } = await responsePayload(response);
    if (payload && (!response.ok || envelopeFailed(payload))) {
      throw envelopeError(payload, response.status, { authKind: "access" });
    }
    if (response.status === 429) {
      throw new QingyanError(
        `清言暂时拒绝了请求：HTTP 429${text ? `：${sanitizeMessage(text, [accessToken], 200)}` : ""}`,
        { kind: "rate_limit", status: 429, code: "rate_limited", signIn: "kept" },
      );
    }
    if (response.status === 401) {
      throw new QingyanError("清言登录态已失效。", {
        kind: "auth",
        status: 401,
        code: "sign_in_expired",
        signIn: "",
      });
    }
    if (!response.ok) {
      throw new QingyanError(
        `清言接口拒绝请求（HTTP ${response.status}）：${sanitizeMessage(text, [accessToken], 260) || contentType || "无响应体"}`,
        {
          kind: "upstream",
          status: 502,
          code: response.status === 403 ? "upstream_forbidden" : "upstream_error",
        },
      );
    }
    const htmlLike = /text\/html|<!doctype html|<html[\s>]|aliyun_waf/i.test(`${contentType} ${String(text).slice(0, 200)}`);
    throw new QingyanError(
      htmlLike
        ? "清言返回了验证页面（可能触发 WAF/风控），请稍后重试或重新登录。"
        : `清言没有返回事件流（Content-Type=${contentType || "空"}）：${sanitizeMessage(text, [accessToken], 200)}`,
      { kind: "protocol", status: 502, code: htmlLike ? "waf_challenge" : "invalid_content_type" },
    );
  }
  if (!response.body) {
    throw new QingyanError("清言响应没有可读流。", {
      kind: "transport",
      status: 502,
      code: "empty_body",
      signIn: "kept",
    });
  }
  return { response, body, spec, prompt: body.messages[0].content[0].text };
}

export async function sendChat(input, init, auth, ctx = {}) {
  const {
    baseURL,
    fetchImpl = globalThis.fetch,
    cookieJar,
    autoDeleteConversations = true,
  } = ctx;
  let request;
  try {
    request = new Request(input, init);
  } catch (error) {
    return errorResponse(
      new QingyanError(`无法读取请求：${sanitizeMessage(error?.message ?? error, [], 200)}`, {
        kind: "invalid",
        status: 400,
        code: "invalid_request",
      }),
    );
  }

  let url;
  try {
    url = new URL(request.url, `${baseURL}/`);
  } catch {
    return errorResponse(
      new QingyanError("无法解析请求地址。", { kind: "invalid", status: 400, code: "invalid_url" }),
    );
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (request.method === "GET" && (path.endsWith("/models") || path === "/models")) {
    return jsonResponse(modelList(modelCatalog(baseURL)));
  }
  if (!(request.method === "POST" && path.endsWith("/chat/completions"))) {
    return errorResponse(
      new QingyanError("智谱清言网页版插件只支持 Chat Completions 和 /models。", {
        kind: "invalid",
        status: 404,
        code: "unsupported_endpoint",
      }),
    );
  }

  const accessToken = String(auth?.access ?? "").trim();
  if (!accessToken) {
    return errorResponse(
      new QingyanError("智谱清言账号未登录，请重新登录。", {
        kind: "auth",
        status: 401,
        code: "sign_in_required",
        signIn: "expired",
      }),
    );
  }

  let inputBody;
  try {
    const text = await request.clone().text();
    inputBody = text ? JSON.parse(text) : {};
  } catch {
    return errorResponse(
      new QingyanError("请求体不是合法 JSON。", { kind: "invalid", status: 400, code: "invalid_json" }),
    );
  }
  if (!isObject(inputBody)) {
    return errorResponse(
      new QingyanError("请求体必须是 JSON 对象。", { kind: "invalid", status: 400, code: "invalid_body" }),
    );
  }

  const deviceId = resolveDeviceId(ctx.deviceId ?? authDeviceId(auth));
  const userId = ctx.userId ?? authUserId(auth);
  const refreshToken = String(auth?.refresh ?? "").trim();
  const signal = init?.signal ?? request.signal;
  let upstream;
  try {
    upstream = await upstreamChat(inputBody, {
      accessToken,
      refreshToken,
      userId,
      fetchImpl,
      baseURL,
      deviceId,
      cookieJar,
      signal,
    });
  } catch (error) {
    return errorResponse(error);
  }

  const events = streamChatEvents(upstream.response.body, {
    prompt: upstream.prompt,
    signal,
  });
  const agentConversation = isAgentMode(upstream.spec);
  const cleanup = (conversationId) => {
    if (!conversationId || autoDeleteConversations === false) return;
    void deleteConversation(conversationId, auth, {
      fetchImpl,
      baseURL,
      deviceId,
      cookieJar,
      userId,
      agent: agentConversation,
    }).catch(() => {});
  };

  if (inputBody.stream === true) {
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (value) => controller.enqueue(encoder.encode(value));
        try {
          for await (const chunk of openAIStream(events, {
            input: inputBody,
            prompt: upstream.prompt,
            onDone: ({ conversationId }) => cleanup(conversationId),
          })) {
            send(chunk);
          }
        } catch (error) {
          if (isAbort(error)) {
            try {
              controller.error(error);
            } catch {
              // 客户端可能已经断开。
            }
            return;
          }
          send(
            sseData({
              error: {
                message: sanitizeMessage(error?.message ?? error, [], 400),
                type:
                  error instanceof QingyanError && error.kind === "auth"
                    ? "authentication_error"
                    : "api_error",
                code: error?.code ?? "stream_error",
              },
            }),
          );
        } finally {
          try {
            controller.close();
          } catch {
            // 已经关闭。
          }
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  try {
    const collected = await collectChat(events);
    const parsed = splitToolEnvelope(collected.text);
    if (!parsed.calls && !String(collected.text ?? "").trim() && !String(collected.reasoning ?? "").trim()) {
      throw new QingyanError("清言本轮没有返回正文或工具调用（可能被风控或截断），可以直接重试。", {
        kind: "protocol",
        status: 502,
        code: "empty_response",
      });
    }
    const message = {
      role: "assistant",
      content: parsed.calls ? parsed.content || null : collected.text,
      ...(collected.reasoning ? { reasoning_content: collected.reasoning } : {}),
      ...(parsed.calls
        ? {
            tool_calls: parsed.calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          }
        : {}),
    };
    const payload = {
      id: completionId(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: inputBody.model ?? DEFAULT_MODEL,
      choices: [
        {
          index: 0,
          message,
          finish_reason: parsed.calls ? "tool_calls" : "stop",
          logprobs: null,
        },
      ],
      usage: usageOf(upstream.prompt, collected.text, collected.reasoning),
      system_fingerprint: "zhipu-qingyan",
    };
    cleanup(collected.conversationId);
    return jsonResponse(payload);
  } catch (error) {
    return errorResponse(error);
  }
}

