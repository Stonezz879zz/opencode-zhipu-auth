import test from "node:test";
import assert from "node:assert/strict";
import { ZhipuQingyanPlugin, _qingyan as q } from "../index.mjs";
import { jsonResponse, sseResponse, jwt, nowSeconds, makeQingyanLoader } from "./helpers.mjs";

const { BASE } = q;

function conversation(name = "conversation", count = 24) {
  return `${name}-${"x".repeat(count)}`;
}

function testAuth(extra = {}) {
  const device = "0123456789abcdef0123456789abcdef";
  const access = jwt({ uid: "u-test", device_id: device, type: "access", is_guest: false, exp: nowSeconds(3600) });
  const refresh = jwt({ uid: "u-test", device_id: device, type: "refresh", is_guest: false, exp: nowSeconds(86400) });
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 3_600_000,
    accountId: "测试用户",
    uid: "u-test",
    metadata: { source: "qingyan-web", uid: "u-test", deviceId: device },
    ...extra,
  };
}

const okFrames = (text, { reasoning = "", conversationId = conversation() } = {}) => [
  {
    status: "init",
    conversation_id: conversationId,
    parts: [
      {
        logic_id: "p1",
        status: "init",
        content: [
          ...(reasoning ? [{ type: "think", think: reasoning.slice(0, 1) }] : []),
          ...(text ? [{ type: "text", text: text.slice(0, 1) }] : []),
        ],
      },
    ],
  },
  {
    status: "init",
    conversation_id: conversationId,
    parts: [
      {
        logic_id: "p1",
        status: "init",
        content: [
          ...(reasoning ? [{ type: "think", think: reasoning.slice(1) }] : []),
          ...(text ? [{ type: "text", text: text.slice(1) }] : []),
        ],
      },
    ],
  },
  {
    status: "finish",
    conversation_id: conversationId,
    parts: [
      {
        logic_id: "p1",
        status: "finish",
        content: [
          ...(reasoning ? [{ type: "think", think: reasoning }] : []),
          ...(text ? [{ type: "text", text }] : []),
        ],
      },
    ],
  },
];

test("SSE：init 增量合并、finish 快照覆盖、think 与正文分别输出", async () => {
  const stream = sseResponse(okFrames("你好", { reasoning: "思考中" })).body;
  const events = [];
  for await (const event of q.streamChatEvents(stream, { prompt: "" })) events.push(event);
  assert.deepEqual(
    events.filter((event) => event.type === "reasoning").map((event) => event.delta),
    ["思", "考中"],
  );
  assert.deepEqual(
    events.filter((event) => event.type === "text").map((event) => event.delta),
    ["你", "好"],
  );
  assert.equal(events.at(-1).type, "done");
  assert.match(events.at(-1).conversationId, /^conversation-/);
});

test("SSE：多个 part 之间保留段落边界；流截断/空流/错误帧按协议报错", async () => {
  const multipart = sseResponse([
    {
      status: "finish",
      conversation_id: "c2",
      parts: [
        { logic_id: "p1", status: "finish", content: [{ type: "think", think: "先想一步" }, { type: "text", text: "第一段" }] },
        { logic_id: "p2", status: "finish", content: [{ type: "think", think: "再想一步" }, { type: "text", text: "第二段" }] },
      ],
    },
  ]).body;
  const events = [];
  for await (const event of q.streamChatEvents(multipart, { prompt: "" })) events.push(event);
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "第一段\n第二段");
  assert.equal(events.filter((e) => e.type === "reasoning").map((e) => e.delta).join(""), "先想一步\n再想一步");

  const truncated = sseResponse([
    { status: "init", parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "半截回答" }] }] },
  ]).body;
  await assert.rejects(
    async () => {
      for await (const _event of q.streamChatEvents(truncated, { prompt: "" })) {
        // 消费到流结束，预期缺少顶层 finish 帧。
      }
    },
    (error) => error?.code === "stream_truncated",
  );

  const empty = sseResponse(["data: [DONE]\n\n"]).body;
  await assert.rejects(
    async () => {
      for await (const _event of q.streamChatEvents(empty, { prompt: "" })) {
        // 没有 JSON 帧。
      }
    },
    (error) => error?.code === "empty_stream",
  );

  const authErrorFrame = sseResponse([{ status: 40103, message: "user needs login", result: null }]).body;
  await assert.rejects(
    async () => {
      for await (const _event of q.streamChatEvents(authErrorFrame, { prompt: "" })) {
        // 预期 40103 帧报错。
      }
    },
    (error) => error instanceof q.QingyanError && error.kind === "auth" && error.code === "sign_in_expired",
  );

  const riskFrame = sseResponse([{ status: 40012, message: "risk control" }]).body;
  await assert.rejects(
    async () => {
      for await (const _event of q.streamChatEvents(riskFrame, { prompt: "" })) {
        // 预期 40012 帧报错。
      }
    },
    (error) => error instanceof q.QingyanError && error.kind === "rate_limit" && error.status === 429 && error.signIn === "kept",
  );
});

test("SSE：提示词回显从开头剥离", async () => {
  const prompt = "【对话记录】\n<|user|>\n你好";
  const stream = sseResponse([
    { status: "finish", conversation_id: "c", parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: `${prompt}\n真实回答` }] }] },
  ]).body;
  const events = [];
  for await (const event of q.streamChatEvents(stream, { prompt })) events.push(event);
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "\n真实回答");
});

test("工具信封解析：新/旧标记、JSON 参数修复、部分调用抢救与正文分离", () => {
  const text =
    '先说一句。\n[function_calls]\n[call:read]{"path":"a.txt"}[/call]\n[call:glob]{"pattern":"*.md"}[/call]\n[/function_calls]';
  const parsed = q.splitToolEnvelope(text);
  assert.equal(parsed.content, "先说一句。");
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0].name, "read");
  assert.deepEqual(JSON.parse(parsed.calls[0].arguments), { path: "a.txt" });
  assert.equal(parsed.calls[1].name, "glob");

  const legacy = q.splitToolEnvelope('<<<TOOL_CALLS>>>[call:read]{"path":"b.txt"}[/call]<<<END_TOOL_CALLS>>>');
  assert.equal(legacy.content, "");
  assert.equal(legacy.calls[0].name, "read");

  const calls = q.parseToolCalls('[call:read]{"path":"a.txt"}[/call]');
  assert.equal(calls.length, 1);
  const salvaged = q.salvagePartialCall('[call:read]{"path":"a.txt"');
  assert.equal(salvaged[0].name, "read");
  assert.deepEqual(JSON.parse(salvaged[0].arguments), { path: "a.txt" });
  const healed = q.parseToolCalls('[call:read]{"path":"C:\\\\temp\\\\a.txt"}[/call]');
  assert.equal(healed[0].name, "read");
});

test("loader 非流式请求返回标准 chat.completion，并清理临时会话", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const text = String(url);
    const path = new URL(text).pathname;
    seen.push({ url: text, init, headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : undefined });
    if (path.endsWith("/backend-api/assistant/stream")) {
      return sseResponse(okFrames("答案", { reasoning: "推理", conversationId: "conv-delete-me" }));
    }
    if (path.endsWith("/conversation/bulk_delete")) {
      return jsonResponse({ status: 0, result: null });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const auth = testAuth();
  const { loader } = await makeQingyanLoader(fetchImpl, auth);
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "你好" }], stream: false }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.object, "chat.completion");
  assert.equal(payload.choices[0].message.content, "答案");
  assert.equal(payload.choices[0].message.reasoning_content, "推理");
  assert.equal(payload.choices[0].finish_reason, "stop");
  assert.equal(payload.usage.prompt_tokens > 0, true);
  assert.equal(payload.model, "chat");

  const chatCall = seen.find((item) => item.url.endsWith("/backend-api/assistant/stream"));
  assert.equal(chatCall.url, `${BASE}/chatglm/backend-api/assistant/stream`);
  assert.equal(chatCall.headers.get("authorization"), `Bearer ${auth.access}`);
  assert.equal(chatCall.headers.get("x-device-id"), "0123456789abcdef0123456789abcdef");
  assert.equal(chatCall.headers.get("accept"), "text/event-stream");
  assert.match(chatCall.headers.get("x-sign"), /^[0-9a-f]{32}$/);
  const sentCookies = q.parseCookieHeader(chatCall.headers.get("cookie"));
  assert.equal(sentCookies.chatglm_token, auth.access);
  assert.equal(sentCookies.chatglm_refresh_token, auth.refresh);
  assert.equal(sentCookies.chatglm_user_id, "u-test");
  assert.equal(chatCall.body.conversation_id, "");
  assert.equal(chatCall.body.messages.length, 1);
  assert.equal(chatCall.body.meta_data.reasoning_effort, "thinking");
  assert.equal("selected_model" in chatCall.body.meta_data, false);

  await new Promise((resolve) => setTimeout(resolve, 20));
  const deleteCall = seen.find((item) => item.url.endsWith("/conversation/bulk_delete"));
  assert.ok(deleteCall, "应删除临时会话");
  assert.deepEqual(deleteCall.body.conversation_ids, ["conv-delete-me"]);
  assert.equal(deleteCall.headers.get("authorization"), `Bearer ${auth.access}`);
});

test("关闭 auto_delete_conversations 后不删除临时会话", async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    const path = new URL(String(url)).pathname;
    seen.push(path);
    if (path.endsWith("/assistant/stream")) return sseResponse(okFrames("ok", { conversationId: "conv-keep" }));
    return jsonResponse({ status: 0, result: null });
  };
  const { loader } = await makeQingyanLoader(fetchImpl, testAuth(), { autoDeleteConversations: false });
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(seen.some((path) => path.includes("bulk_delete")), false);
});

test("loader 流式请求输出 OpenAI SSE、reasoning_content 与 [DONE]", async () => {
  const fetchImpl = async () =>
    sseResponse(okFrames("你好", { reasoning: "想一想", conversationId: "conv-stream" }));
  const { loader } = await makeQingyanLoader(fetchImpl, testAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"reasoning_content":"想"/);
  assert.match(text, /"reasoning_content":"一想"/);
  assert.match(text, /"content":"你好"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /"usage":\{/);
  assert.match(text, /data: \[DONE\]/);
  const finishIndex = text.indexOf('"finish_reason":"stop"');
  const doneIndex = text.indexOf("data: [DONE]");
  assert.equal(finishIndex < doneIndex, true);
});

test("工具调用在流式与非流式下都转换为 OpenAI tool_calls", async () => {
  const envelope = '[function_calls]\n[call:read]{"path":"a.txt"}[/call]\n[call:glob]{"pattern":"*.md"}[/call]\n[/function_calls]';
  const toolFrames = [
    {
      status: "init",
      conversation_id: "conv-tool",
      parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "[function_" }] }],
    },
    {
      status: "init",
      conversation_id: "conv-tool",
      parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: envelope.slice("[function_".length) }] }],
    },
    {
      status: "finish",
      conversation_id: "conv-tool",
      parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: envelope }] }],
    },
  ];
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }];

  const { loader } = await makeQingyanLoader(async () => sseResponse(toolFrames), testAuth());
  const streamRes = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "读文件" }], tools, stream: true }),
  });
  const streamText = await streamRes.text();
  assert.match(streamText, /"tool_calls"/);
  assert.match(streamText, /"name":"read"/);
  assert.match(streamText, /"name":"glob"/);
  assert.match(streamText, /"finish_reason":"tool_calls"/);
  assert.match(streamText, /data: \[DONE\]/);
  assert.doesNotMatch(streamText, /\[function_calls\]/);
  assert.doesNotMatch(streamText, /"content":"先/);

  const nonStreamRes = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "读文件" }], tools }),
  });
  const payload = await nonStreamRes.json();
  assert.equal(payload.choices[0].finish_reason, "tool_calls");
  assert.equal(payload.choices[0].message.content, null);
  assert.equal(payload.choices[0].message.tool_calls.length, 2);
  assert.equal(payload.choices[0].message.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(payload.choices[0].message.tool_calls[0].function.arguments), { path: "a.txt" });
});

test("流在结束帧前中断时返回 SSE 错误帧，不伪造 finish_reason 或 [DONE]", async () => {
  const truncatedFrames = [
    { status: "init", parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "半句" }] }] },
  ];
  const { loader } = await makeQingyanLoader(async () => sseResponse(truncatedFrames), testAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "你好" }], stream: true }),
  });
  const text = await response.text();
  assert.match(text, /"code":"stream_truncated"/);
  assert.doesNotMatch(text, /"finish_reason":"stop"/);
  assert.doesNotMatch(text, /data: \[DONE\]/);

  const nonStream = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "你好" }], stream: false }),
  });
  assert.equal(nonStream.status, 502);
  assert.equal((await nonStream.json()).error.code, "stream_truncated");
});

test("上游风控 40012 映射 429 kept；403 映射 502；网络失败 502；非 SSE 响应报错", async () => {
  const risky = await makeQingyanLoader(
    async () => jsonResponse({ status: 40012, message: "risk control" }, 400),
    testAuth(),
  );
  const riskRes = await risky.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(riskRes.status, 429);
  assert.equal(riskRes.headers.get("x-magpie-sign-in"), "kept");
  const riskBody = await riskRes.json();
  assert.equal(riskBody.error.code, "risk_control");

  const forbidden = await makeQingyanLoader(async () => jsonResponse({ status: 0, message: "forbidden" }, 403), testAuth());
  const forbiddenRes = await forbidden.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(forbiddenRes.status, 502);
  assert.equal(forbiddenRes.headers.get("x-magpie-sign-in"), null);

  const broken = await makeQingyanLoader(async () => {
    throw new TypeError("connection refused");
  }, testAuth());
  const brokenRes = await broken.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(brokenRes.status, 502);
  assert.equal((await brokenRes.json()).error.code, "upstream_unreachable");

  const notSse = await makeQingyanLoader(async () => jsonResponse({ status: 0, result: {} }), testAuth());
  const notSseRes = await notSse.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(notSseRes.status, 502);
  assert.equal((await notSseRes.json()).error.code, "invalid_content_type");

  const html = await makeQingyanLoader(
    async () => new Response("<!DOCTYPE html><html>aliyun_waf</html>", { status: 200, headers: { "content-type": "text/html" } }),
    testAuth(),
  );
  const htmlRes = await html.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(htmlRes.status, 502);
  assert.match((await htmlRes.json()).error.message, /WAF|验证/);
});

test("loader 支持 GET /models、拒绝不支持的端点与非法 JSON 请求体", async () => {
  const { loader } = await makeQingyanLoader(async () => jsonResponse({}), testAuth());
  const models = await loader.fetch(`${BASE}/v1/models`, { method: "GET" });
  assert.equal(models.status, 200);
  const list = await models.json();
  assert.equal(list.object, "list");
  assert.equal(list.data.some((model) => model.id === "chat"), true);

  const notFound = await loader.fetch(`${BASE}/v1/embeddings`, { method: "POST", body: "{}" });
  assert.equal(notFound.status, 404);
  assert.equal((await notFound.json()).error.code, "unsupported_endpoint");

  const bad = await loader.fetch(`${BASE}/v1/chat/completions`, { method: "POST", body: "not-json" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, "invalid_json");
});

test("上游 HTTP 200 业务认证码 40102/40103 返回裸 401 交给 loader 续期；无刷新令牌标记 expired", async () => {
  const auth = testAuth();
  const envelope = await makeQingyanLoader(
    async (url) => {
      if (String(url).includes("/user/refresh")) return jsonResponse({ status: 40012 }, 400);
      return jsonResponse({ status: 40103, message: "user needs login" }, 200);
    },
    auth,
  );
  const response = await envelope.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  // 首次 200 信封 40103 → 裸 401 → loader 续期被拒（40012）→ expired
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");

  const noRefresh = testAuth({ refresh: "" });
  const bare = await makeQingyanLoader(async () => jsonResponse({ status: 40103, message: "user needs login" }, 200), noRefresh);
  const res = await bare.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired");
});

test("流式响应在取消时保留 AbortError，不吞掉取消信号", async () => {
  const controller = new AbortController();
  const fetchImpl = async (_url, init) => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ status: "init", parts: [] })}\n\n`));
      },
    });
    init.signal?.addEventListener("abort", () => {
      try {
        // 保持流打开，直到上游被 abort。
      } catch {}
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  };
  const { loader } = await makeQingyanLoader(fetchImpl, testAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }], stream: true }),
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(
    () => response.text(),
    (error) => error?.name === "AbortError" || error?.code === "ABORT_ERR",
  );
});
