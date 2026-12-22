import test from "node:test";
import assert from "node:assert/strict";
import { _qingyan as q } from "../index.mjs";
import { jsonResponse, sseResponse, jwt, nowSeconds, makeQingyanLoader, makeQingyan } from "./helpers.mjs";

const { BASE } = q;
const DEVICE = "0123456789abcdef0123456789abcdef";

function agentAuth(extra = {}) {
  const access = jwt({ uid: "u-agent", device_id: DEVICE, type: "access", is_guest: false, exp: nowSeconds(3600) });
  const refresh = jwt({ uid: "u-agent", device_id: DEVICE, type: "refresh", is_guest: false, exp: nowSeconds(86400) });
  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + 3_600_000,
    accountId: "Agent 测试",
    uid: "u-agent",
    metadata: { source: "qingyan-web", uid: "u-agent", deviceId: DEVICE },
    ...extra,
  };
}

test("内置 Agent 模型：任务（agent-*）、AgentMore（agentmore-*）与引擎（engine-*）", async () => {
  const plugin = await makeQingyan(async () => jsonResponse({}));
  const cfg = { provider: {} };
  await plugin.config(cfg);
  const models = cfg.provider["zhipu-qingyan"].models;
  assert.deepEqual(Object.keys(models), [
    "chat", "glm-5.3-flash", "glm-5.3", "deep",
    "agent", "agent-glm-5.3-flash", "agent-glm-5.3",
    "agentmore", "agentmore-glm-5.3-flash", "agentmore-glm-5.3",
    "engine", "engine-glm-5.3-flash", "engine-glm-5.3",
  ]);
  assert.deepEqual(models.agent.variants, {
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  });
  assert.equal(models.agent.tool_call, true);
  assert.equal(models.engine.tool_call, true);
  assert.equal(models["agent-glm-5.3"].name, "GLM-5.3（清言任务）");
  assert.equal(models["agentmore-glm-5.3-flash"].name, "GLM-5.3-Flash（清言 AgentMore）");
  assert.equal(models["engine-glm-5.3"].name, "GLM-5.3（清言 Agent 引擎）");
});

test("Agent 请求映射：chat_agent / engine_agent 使用 low/high/max 档位与新版 meta_data", () => {
  const task = q.mapChatRequest({
    model: "agent-glm-5.3",
    messages: [{ role: "user", content: "帮我调研一下" }],
    reasoning_effort: "max",
  });
  assert.equal(task.assistant_id, "65940acff94777010aa6b796");
  assert.equal(task.conversation_id, "");
  assert.equal(task.chat_type, "user_chat");
  assert.equal("project_id" in task, false);
  assert.equal(task.meta_data.chat_mode, "chat_agent");
  assert.equal(task.meta_data.reasoning_effort, "max");
  assert.equal(task.meta_data.selected_model, "glm-5.3");
  assert.equal(task.meta_data.is_networking, true);
  assert.deepEqual(task.meta_data.mcp_list, []);
  assert.equal(task.meta_data.cogview.rm_label_watermark, false);
  assert.match(task.messages[0].content[0].text, /帮我调研一下/);

  const auto = q.mapChatRequest({ model: "agent", messages: [{ role: "user", content: "hi" }] });
  assert.equal(auto.meta_data.selected_model, "glm-5.3-flash");
  assert.equal(auto.meta_data.reasoning_effort, "high");
  const low = q.mapChatRequest({
    model: "agent-glm-5.3-flash",
    messages: [{ role: "user", content: "hi" }],
    reasoning_effort: "low",
  });
  assert.equal(low.meta_data.reasoning_effort, "low");
  const off = q.mapChatRequest({
    model: "agent-glm-5.3",
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "disabled" },
  });
  assert.equal(off.meta_data.reasoning_effort, "low");

  const agentmore = q.mapChatRequest({ model: "agentmore-glm-5.3-flash", messages: [{ role: "user", content: "hi" }] });
  assert.equal(agentmore.meta_data.chat_mode, "chat_agent");
  assert.equal(agentmore.meta_data.selected_model, "glm-5.3-flash");

  const engine = q.mapChatRequest({ model: "engine-glm-5.3", messages: [{ role: "user", content: "hi" }] });
  assert.equal(engine.meta_data.chat_mode, "engine_agent");
  assert.equal(engine.meta_data.reasoning_effort, "high");
  assert.equal(engine.meta_data.selected_model, "glm-5.3");
  assert.equal(engine.meta_data.is_networking, true);
  const engineAuto = q.mapChatRequest({ model: "engine", messages: [{ role: "user", content: "hi" }] });
  assert.equal(engineAuto.meta_data.chat_mode, "engine_agent");
  assert.equal(engineAuto.meta_data.selected_model, "glm-5.3-flash");

  // 普通网页模型仍走 legacy 字段
  const chat = q.mapChatRequest({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], reasoning_effort: "max" });
  assert.equal("chat_mode" in chat.meta_data, true);
  assert.equal(chat.meta_data.chat_mode, "");
  assert.equal(chat.meta_data.reasoning_effort, "deep_thinking");
  assert.equal("mcp_list" in chat.meta_data, false);
});

test("v2 实时目录解析 Agent 场景：agent_model / agentmore 与默认模型修正", () => {
  const v2 = {
    main_chat: {
      default: { non_vip: "glm-5.3-flash" },
      models: [
        { display_name: "GLM-5.3-Flash", selected_model: "glm-5.3-flash", reasoning_efforts: [{ effort: "" }, { effort: "thinking" }] },
      ],
    },
    agent_model: {
      default: { non_vip: "glm-5.3", guest: "glm-5.3-flash" },
      models: [
        { display_name: "GLM-5.3", selected_model: "glm-5.3", reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] },
        { display_name: "GLM-5.3-Flash", selected_model: "glm-5.3-flash", reasoning_efforts: [{ effort: "low" }, { effort: "high" }] },
        { display_name: "GLM-5.5", selected_model: "glm-5.5", description: "新模型", reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] },
        { display_name: "Off", selected_model: "glm-off", chat_switch: false },
      ],
    },
    agentmore: {
      default: { non_vip: "glm-5.3-flash" },
      models: [
        { display_name: "GLM-5.3-Flash", selected_model: "glm-5.3-flash", reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] },
        { display_name: "GLM-5.6", selected_model: "glm-5.6", reasoning_efforts: [{ effort: "low" }, { effort: "max" }] },
      ],
    },
    coding_plan: { models: [{ display_name: "GLM-9", selected_model: "glm-9" }] },
  };
  const live = q.liveCatalogFromV2(v2);
  assert.equal(live.main["glm-5.3-flash"].mode, "assistant");
  assert.equal(live.collections.agent["agent-glm-5.3"].mode, "chat_agent");
  assert.equal(live.collections.agent["agent-glm-5.3"].scene, "agent_model");
  assert.equal(live.collections.agent["agent-glm-5.5"].name, "GLM-5.5（清言任务）");
  assert.equal(live.collections.agent["agent-glm-off"], undefined);
  assert.equal(live.collections.agentmore["agentmore-glm-5.6"].mode, "chat_agent");
  assert.equal(live.collections.agentmore["agentmore-glm-5.6"].scene, "agentmore");
  assert.equal(live.collections.engine["engine-glm-5.6"].mode, "engine_agent");
  assert.equal(live.collections.engine["engine-glm-5.6"].scene, "agentmore");
  assert.deepEqual(live.collections.engine["engine-glm-5.6"].efforts, ["low", "max"]);
  assert.equal(live.defaults.agent_model, "glm-5.3");
  assert.equal(live.collections.main, undefined);
  assert.equal(Object.values(live.specs).some((spec) => spec.id.includes("glm-9")), false);

  const merged = q.applyLiveDefaults(q.mergeModelSpecs(q.MODEL_SPECS, live.specs), live);
  const ids = merged.map((spec) => spec.id);
  assert.equal(ids.includes("agent-glm-5.5"), true);
  assert.equal(ids.includes("agentmore-glm-5.6"), true);
  assert.equal(ids.includes("engine-glm-5.6"), true);
  assert.equal(merged.find((spec) => spec.id === "agent").selectedModel, "glm-5.3");
  assert.equal(merged.find((spec) => spec.id === "agentmore").selectedModel, "glm-5.3-flash");
  assert.equal(merged.find((spec) => spec.id === "engine").selectedModel, "glm-5.3-flash");
  assert.deepEqual(merged.find((spec) => spec.id === "agent-glm-5.3-flash").efforts, ["low", "high"]);
  assert.deepEqual(merged.find((spec) => spec.id === "agent-glm-5.3").efforts, ["low", "high", "max"]);
});

test("loader 对 agent 模型请求 /agent-api/chat/stream，解析 Agent 帧并忽略云端工具步骤", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    calls.push({ pathname, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (pathname.endsWith("/conversation/delete")) return jsonResponse({ status: 0, result: null });
    if (pathname.endsWith("/agent-api/chat/stream")) {
      return sseResponse([
        {
          status: "init",
          conversation_id: "conv-agent-1",
          meta_data: { if_increase_push: true },
          parts: [{ logic_id: "p1", status: "init", content: [{ type: "think", think: "规划步骤" }] }],
        },
        {
          status: "init",
          meta_data: { if_increase_push: true },
          parts: [
            {
              logic_id: "p1",
              status: "init",
              content: [{ type: "tool_calls", tool_calls: { id: "call_cloud_1", name: "web_search", arguments: '{"q":"GLM"}' } }],
            },
          ],
        },
        {
          status: "init",
          meta_data: { if_increase_push: true },
          parts: [
            {
              logic_id: "p2",
              status: "init",
              content: [{ type: "tool_result", tool_calls: { name: "web_search" }, content: [{ type: "text", text: "云端搜索结果" }] }],
            },
          ],
        },
        {
          status: "waiting",
          meta_data: { if_increase_push: true },
          parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "最终" }] }],
        },
        {
          status: "init",
          meta_data: { if_increase_push: true },
          parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: " answer" }] }],
        },
        {
          status: "finish",
          conversation_id: "conv-agent-1",
          meta_data: { if_increase_push: false },
          parts: [
            {
              logic_id: "p1",
              status: "finish",
              content: [
                { type: "text", text: "最终 answer" },
                { type: "image", image: [{ image_url: "https://img.example/x.png" }] },
                { type: "file", file: { file_name: "报告.pdf", file_url: "https://file.example/x.pdf" } },
              ],
            },
            {
              logic_id: "p2",
              status: "finish",
              content: [{ type: "tool_result", tool_calls: { name: "web_search" }, content: [{ type: "text", text: "云端搜索结果" }] }],
            },
          ],
        },
      ]);
    }
    return jsonResponse({ error: "unexpected " + pathname }, 500);
  };
  const { loader } = await makeQingyanLoader(fetchImpl, agentAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "agent-glm-5.3",
      messages: [{ role: "user", content: "调研 GLM" }],
      reasoning_effort: "max",
    }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.choices[0].finish_reason, "stop");
  assert.equal(payload.choices[0].message.content, "最终 answer\n![](https://img.example/x.png)\n[报告.pdf](https://file.example/x.pdf)");
  assert.equal(payload.choices[0].message.reasoning_content, "规划步骤");
  assert.equal(payload.choices[0].message.tool_calls, undefined);

  const chatCall = calls.find((call) => call.pathname.endsWith("/agent-api/chat/stream"));
  assert.equal(chatCall.method, "POST");
  assert.equal(chatCall.body.meta_data.chat_mode, "chat_agent");
  assert.equal(chatCall.body.meta_data.reasoning_effort, "max");
  assert.equal(chatCall.body.meta_data.selected_model, "glm-5.3");
  assert.equal(chatCall.body.meta_data.is_networking, true);
  assert.equal(chatCall.body.chat_type, "user_chat");

  await new Promise((resolve) => setTimeout(resolve, 25));
  const deleteCall = calls.find((call) => call.pathname.endsWith("/agent-api/conversation/delete"));
  assert.ok(deleteCall, "应调用 Agent 会话删除接口");
  assert.equal(deleteCall.method, "DELETE");
  assert.deepEqual(deleteCall.body.conversation_ids, ["conv-agent-1"]);
});

test("loader 对 engine 模型请求 /mainchat-api/engine/stream 并流式输出", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    calls.push({ pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (pathname.endsWith("/conversation/delete")) return jsonResponse({ status: 0, result: null });
    if (pathname.endsWith("/mainchat-api/engine/stream")) {
      return sseResponse([
        {
          status: "init",
          conversation_id: "conv-engine-1",
          meta_data: { if_increase_push: true },
          parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "引擎" }] }],
        },
        {
          status: "finish",
          conversation_id: "conv-engine-1",
          meta_data: { if_increase_push: false },
          parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: "引擎回答" }] }],
        },
      ]);
    }
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const { loader } = await makeQingyanLoader(fetchImpl, agentAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({
      model: "engine-glm-5.3-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      reasoning_effort: "low",
    }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /"content":"引擎回答"/);
  assert.match(text, /"finish_reason":"stop"/);
  assert.match(text, /data: \[DONE\]/);
  const engineCall = calls.find((call) => call.pathname.endsWith("/mainchat-api/engine/stream"));
  assert.equal(engineCall.body.meta_data.chat_mode, "engine_agent");
  assert.equal(engineCall.body.meta_data.reasoning_effort, "low");
  assert.equal(engineCall.body.meta_data.selected_model, "glm-5.3-flash");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(calls.some((call) => call.pathname.endsWith("/agent-api/conversation/delete")), true);
});

test("Agent 全量快照帧（if_increase_push=false）覆盖而不是重复追加", async () => {
  const fetchImpl = async () =>
    sseResponse([
      {
        status: "init",
        meta_data: { if_increase_push: false },
        parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "第一段" }] }],
      },
      {
        status: "init",
        meta_data: { if_increase_push: false },
        parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: "第一段第二段" }] }],
      },
      {
        status: "finish",
        conversation_id: "conv-snapshot",
        meta_data: { if_increase_push: false },
        parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: "第一段第二段" }] }],
      },
    ]);
  const { loader } = await makeQingyanLoader(fetchImpl, agentAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent-glm-5.3", messages: [{ role: "user", content: "hi" }] }),
  });
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "第一段第二段");
});

test("Agent 工具结果展示文本（show_type=mc_tool_result*）不进入最终回答正文", async () => {
  const frames = [
    {
      status: "init",
      meta_data: { if_increase_push: true },
      parts: [
        {
          logic_id: "p1",
          status: "init",
          meta_data: { show_type: "mc_tool_result2" },
          content: [{ type: "text", text: "内部工具结果" }],
        },
      ],
    },
    {
      status: "finish",
      conversation_id: "conv-tool",
      parts: [
        {
          logic_id: "p1",
          status: "finish",
          meta_data: { show_type: "mc_tool_result2" },
          content: [{ type: "text", text: "内部工具结果" }],
        },
        { logic_id: "p2", status: "finish", content: [{ type: "text", text: "最终回答" }] },
      ],
    },
  ];
  const { loader } = await makeQingyanLoader(async () => sseResponse(frames), agentAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent-glm-5.3", messages: [{ role: "user", content: "hi" }] }),
  });
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "最终回答");
});

test("Agent 错误语义：HTTP 200 -1001 积分不足 → 402 kept；帧错误与排队/受限码", async () => {
  const noCredits = await makeQingyanLoader(
    async () => jsonResponse({ status: -1001, message: "剩余积分不足，可购买积分充值包获得更多积分", result: null }),
    agentAuth(),
  );
  const res = await noCredits.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res.status, 402);
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept");
  const body = await res.json();
  assert.equal(body.error.code, "insufficient_credits");
  assert.equal(body.error.type, "insufficient_quota");
  assert.match(body.error.message, /积分不足/);

  const frameQuota = await makeQingyanLoader(
    async () =>
      sseResponse([
        {
          status: "error",
          last_error: { error_code: -1001, err_msg: "剩余积分不足，可购买积分充值包获得更多积分" },
        },
      ]),
    agentAuth(),
  );
  const frameRes = await frameQuota.loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(frameRes.status, 402);
  assert.equal(frameRes.headers.get("x-magpie-sign-in"), "kept");
  assert.equal((await frameRes.json()).error.code, "insufficient_credits");

  const cases = [
    [{ status: 10062, message: "高峰期排队中" }, 429, "queued", "rate_limit_error"],
    [{ status: 10063, message: "当前模型访问受限" }, 403, "model_access_limited", "permission_error"],
    [{ status: -1010, message: "vip limit" }, 403, "vip_limit", "permission_error"],
    [{ status: -1009, message: "too many tasks" }, 429, "task_limit", "rate_limit_error"],
  ];
  for (const [envelope, status, code, type] of cases) {
    const { loader } = await makeQingyanLoader(async () => jsonResponse(envelope), agentAuth());
    const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.status, status, code);
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept", code);
    const payload = await response.json();
    assert.equal(payload.error.code, code);
    assert.equal(payload.error.type, type);
  }
});

test("Agent intervene 帧返回 400 content_intervened，不标记登录失效", async () => {
  const { loader } = await makeQingyanLoader(
    async () =>
      sseResponse([
        { status: "intervene", last_error: { intervene_text: "内容涉及敏感信息，已被拦截" } },
      ]),
    agentAuth(),
  );
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-magpie-sign-in"), null);
  const payload = await response.json();
  assert.equal(payload.error.code, "content_intervened");
  assert.match(payload.error.message, /敏感/);
});

test("Agent 会话删除失败时回退 mainchat bulk_delete", async () => {
  const calls = [];
  const { loader } = await makeQingyanLoader(async (url, init = {}) => {
    const pathname = new URL(String(url)).pathname;
    calls.push({ pathname, method: init.method });
    if (pathname.endsWith("/conversation/delete")) return jsonResponse({ error: "not supported" }, 404);
    if (pathname.endsWith("/conversation/bulk_delete")) return jsonResponse({ status: 0, result: null });
    return sseResponse([
      {
        status: "finish",
        conversation_id: "conv-fallback",
        parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: "ok" }] }],
      },
    ]);
  }, agentAuth());
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "agent", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(calls.some((call) => call.pathname.endsWith("/agent-api/conversation/delete")), true);
  assert.equal(calls.some((call) => call.pathname.endsWith("/mainchat-api/conversation/bulk_delete")), true);
});

test("provider.models 合并 v2 的 main_chat 与 Agent 场景，自动模型采用实时默认值", async () => {
  const plugin = await makeQingyan(async () =>
    jsonResponse({
      status: 0,
      result: {
        main_chat: {
          default: { non_vip: "glm-5.3-flash" },
          models: [{ display_name: "GLM-5.3-Flash", selected_model: "glm-5.3-flash", reasoning_efforts: [{ effort: "" }, { effort: "thinking" }] }],
        },
        agent_model: {
          default: { non_vip: "glm-5.3" },
          models: [
            { display_name: "GLM-5.3", selected_model: "glm-5.3", reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] },
            { display_name: "GLM-5.7", selected_model: "glm-5.7", reasoning_efforts: [{ effort: "low" }, { effort: "max" }] },
          ],
        },
        agentmore: {
          default: { non_vip: "glm-5.3-flash" },
          models: [{ display_name: "GLM-5.3-Flash", selected_model: "glm-5.3-flash", reasoning_efforts: [{ effort: "low" }, { effort: "high" }] }],
        },
      },
    }),
  );
  const models = await plugin.provider.models({ api: BASE }, { auth: agentAuth() });
  assert.equal(models.agent.name, "清言任务 · 自动（积分）");
  assert.equal(models["agent-glm-5.7"].name, "GLM-5.7（清言任务）");
  assert.deepEqual(models["agent-glm-5.7"].variants, {
    low: { reasoningEffort: "low" },
    max: { reasoningEffort: "max" },
  });
  assert.equal(models["agentmore-glm-5.3-flash"].name, "GLM-5.3-Flash（清言 AgentMore）");
  assert.equal(models["engine-glm-5.3-flash"].name, "GLM-5.3-Flash（清言 Agent 引擎）");
  assert.equal(models["glm-5.3"].name, "GLM-5.3（清言网页）");
  assert.equal(models[Symbol.for("magpie.fellBack")], undefined);
});
