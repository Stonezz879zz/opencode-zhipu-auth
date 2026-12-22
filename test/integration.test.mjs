import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ZhipuPlugin, ZhipuQingyanPlugin, _qingyan as q } from "../index.mjs";
import { jwt, nowSeconds } from "./helpers.mjs";

async function startServer(handler) {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", async () => {
      try {
        const url = new URL(req.url, `http://${req.headers.host}`);
        await handler({ req, res, url, body });
      } catch (error) {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(error?.stack ?? error) }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sendJson(res, body, status = 200, headers = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function sendSse(res, frames) {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  res.end();
}

function startMockQingyan() {
  const state = {
    uid: "u-integration-1",
    nickname: "集成测试用户",
    deviceId: "",
    access: "",
    refresh: "",
    checkedIn: false,
    calls: [],
    lastChat: null,
    lastDelete: null,
    lastAgentChat: null,
    lastAgentDelete: null,
  };

  function issue(deviceId) {
    state.deviceId = deviceId;
    state.access = jwt({ uid: state.uid, device_id: deviceId, type: "access", is_guest: false, exp: nowSeconds(7200) });
    state.refresh = jwt({ uid: state.uid, device_id: deviceId, type: "refresh", is_guest: false, exp: nowSeconds(172800) });
  }

  const handler = async ({ req, res, url, body }) => {
    const pathname = url.pathname;
    const headers = req.headers;
    const entry = { method: req.method, pathname, search: url.search, headers, body };
    state.calls.push(entry);

    // 校验签名与设备号头，模拟清言网关的基础校验
    const ts = String(headers["x-timestamp"] ?? "");
    const nonce = String(headers["x-nonce"] ?? "");
    const sign = String(headers["x-sign"] ?? "");
    if (!/^\d{13}$/.test(ts) || !/^[0-9a-f]{32}$/.test(nonce)) {
      return sendJson(res, { status: 40004, message: "bad request(40004)", result: null }, 400);
    }
    if (headers["x-device-id"] && !/^[0-9a-f]{32}$/i.test(headers["x-device-id"])) {
      return sendJson(res, { status: 40004, message: "bad request(40004)", result: null }, 400);
    }
    if (sign !== q.md5(`${ts}-${nonce}-${q.SIGN_SECRET}`)) {
      return sendJson(res, { status: 40004, message: "bad request(40004)", result: null }, 400);
    }

    if (pathname === "/chatglm/user-api/user/refresh") {
      if (!String(headers.authorization ?? "").startsWith("Bearer ")) {
        return sendJson(res, { status: 40012, message: "bad request(40012)", result: null }, 400);
      }
      issue(String(headers["x-device-id"] ?? ""));
      return sendJson(res, {
        status: 0,
        result: { access_token: state.access, refresh_token: state.refresh, user_id: state.uid, is_guest: false },
      });
    }

    if (pathname === "/chatglm/user-api/user/info") {
      if (headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(res, { status: 40103, message: "user needs login", result: null }, 401);
      }
      return sendJson(res, {
        status: 0,
        result: {
          _id: state.uid,
          nickname: state.nickname,
          member_info: { left_score: "1888.00", token_left_percent: "70%", level: "vip", member_status: 2 },
        },
      });
    }

    if (pathname === "/chatglm/agent-api/operation/detail") {
      if (headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(res, { status: 40102, message: "unauthorized", result: null }, 401);
      }
      if (url.searchParams.get("tag") !== "available_models_v2") {
        return sendJson(res, { status: 40004, message: "bad tag", result: null }, 400);
      }
      return sendJson(res, {
        status: 0,
        result: {
          main_chat: {
            default: { vip: "glm-5.3" },
            models: [
              {
                display_name: "GLM-5.3",
                selected_model: "glm-5.3",
                reasoning_efforts: [{ effort: "", display_name: "快速" }, { effort: "thinking" }, { effort: "deep_thinking" }],
              },
              {
                display_name: "GLM-5.4",
                selected_model: "glm-5.4",
                description: "旗舰模型",
                reasoning_efforts: [{ effort: "", display_name: "快速" }, { effort: "thinking" }, { effort: "deep_thinking" }],
              },
            ],
          },
          coding_plan: { models: [{ display_name: "GLM-9", selected_model: "glm-9" }] },
        },
      });
    }

    if (pathname === "/chatglm/backend-api/assistant/stream") {
      if (headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(res, { status: 40103, message: "user needs login", result: null }, 401);
      }
      const payload = JSON.parse(body);
      state.lastChat = payload;
      const prompt = payload.messages[0].content[0].text;
      const conversationId = "conv-integration-1";
      const useTool = prompt.includes("USE_TOOL");
      if (useTool) {
        const envelope = '[function_calls]\n[call:read]{"path":"a.txt"}[/call]\n[/function_calls]';
        return sendSse(res, [
          { status: "init", conversation_id: conversationId, parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: envelope.slice(0, 16) }] }] },
          { status: "finish", conversation_id: conversationId, parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text: envelope }] }] },
        ]);
      }
      const thinking = payload.meta_data.reasoning_effort === "thinking" || payload.meta_data.reasoning_effort === "deep_thinking";
      const answer = "集成回答：" + payload.meta_data.selected_model;
      return sendSse(res, [
        {
          status: "init",
          conversation_id: conversationId,
          parts: [{ logic_id: "p1", status: "init", content: [...(thinking ? [{ type: "think", think: "思考" }] : []), { type: "text", text: answer.slice(0, 2) }] }],
        },
        {
          status: "finish",
          conversation_id: conversationId,
          parts: [{ logic_id: "p1", status: "finish", content: [...(thinking ? [{ type: "think", think: "思考完毕" }] : []), { type: "text", text: answer }] }],
        },
      ]);
    }

    if (pathname === "/chatglm/agent-api/chat/stream") {
      if (headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(res, { status: 40103, message: "user needs login" }, 401);
      }
      const payload = JSON.parse(body);
      state.lastAgentChat = payload;
      const answer = "Agent 集成回答：" + payload.meta_data.selected_model;
      return sendSse(res, [
        {
          status: "init",
          conversation_id: "conv-agent-integration",
          meta_data: { if_increase_push: true },
          parts: [{ logic_id: "pa", status: "init", content: [{ type: "text", text: answer.slice(0, 4) }] }],
        },
        {
          status: "finish",
          conversation_id: "conv-agent-integration",
          meta_data: { if_increase_push: false },
          parts: [{ logic_id: "pa", status: "finish", content: [{ type: "text", text: answer }] }],
        },
      ]);
    }

    if (pathname === "/chatglm/agent-api/conversation/delete" && req.method === "DELETE") {
      state.lastAgentDelete = JSON.parse(body);
      return sendJson(res, { status: 0, result: null });
    }

    if (pathname === "/chatglm/mainchat-api/conversation/bulk_delete") {
      state.lastDelete = JSON.parse(body);
      return sendJson(res, { status: 0, result: null });
    }

    if (pathname === "/chatglm/member-api/member/daily_login_score") {
      if (headers.authorization !== `Bearer ${state.access}`) {
        return sendJson(res, { status: 40103, message: "user needs login" }, 401);
      }
      if (state.checkedIn) return sendJson(res, { status: 0, result: { score: 0 } });
      state.checkedIn = true;
      return sendJson(res, { status: 0, result: { score: 15 } });
    }

    return sendJson(res, { error: "unexpected " + pathname }, 404);
  };

  return { state, handler };
}

test("清言网页版端到端：本地 HTTP 上游 → 粘贴登录 → 模型目录 → 对话/流式/工具 → 额度 → 签到 → 会话清理", async () => {
  const backend = startMockQingyan();
  const server = await startServer(backend.handler);
  try {
    const plugin = await ZhipuQingyanPlugin({}, { baseURL: server.base, timeoutMs: 5000 });
    const paste = plugin.auth.methods.find((method) => method.label.includes("粘贴"));
    const seedRefresh = "initial-refresh-token-0123456789.abcdefghijklmnopqrstuvwxyz";
    const flow = await paste.authorize({ cookie: `chatglm_refresh_token=${seedRefresh}; chatglm_user_id=seed` });
    const result = await flow.callback();
    assert.equal(result.type, "success");
    assert.equal(result.accountId, "集成测试用户");
    assert.equal(result.uid, "u-integration-1");
    assert.equal(result.metadata.plan, "VIP");
    assert.match(result.metadata.deviceId, /^[0-9a-f]{32}$/);

    const auth = { ...result, type: "oauth" };

    const models = await plugin.provider.models({ api: server.base }, { auth });
    assert.deepEqual(Object.keys(models), [
      "chat", "glm-5.3-flash", "glm-5.3", "deep",
      "agent", "agent-glm-5.3-flash", "agent-glm-5.3",
      "agentmore", "agentmore-glm-5.3-flash", "agentmore-glm-5.3",
      "engine", "engine-glm-5.3-flash", "engine-glm-5.3",
      "glm-5.4",
    ]);
    assert.equal(models["glm-5.4"].name, "GLM-5.4（清言网页）");
    assert.equal(models["glm-5.4"].api.url, server.base);

    const loader = await plugin.auth.loader(async () => auth);
    const nonStream = await loader.fetch(`${server.base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "glm-5.3",
        messages: [{ role: "user", content: "你好" }],
        reasoning_effort: "high",
      }),
    });
    assert.equal(nonStream.status, 200);
    const payload = await nonStream.json();
    assert.equal(payload.choices[0].message.content, "集成回答：glm-5.3");
    assert.equal(payload.choices[0].message.reasoning_content, "思考完毕");
    assert.equal(payload.choices[0].finish_reason, "stop");
    assert.equal(backend.state.lastChat.meta_data.selected_model, "glm-5.3");
    assert.equal(backend.state.lastChat.meta_data.reasoning_effort, "thinking");
    const chatHeaders = new Headers(backend.state.calls.find((c) => c.pathname.endsWith("/assistant/stream")).headers);
    assert.equal(chatHeaders.get("authorization"), `Bearer ${result.access}`);
    const sentCookies = q.parseCookieHeader(chatHeaders.get("cookie"));
    assert.equal(sentCookies.chatglm_token, result.access);
    assert.equal(sentCookies.chatglm_refresh_token, result.refresh);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(backend.state.lastDelete, {
      conversation_ids: ["conv-integration-1"],
      assistant_id: "65940acff94777010aa6b796",
    });

    const stream = await loader.fetch(`${server.base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    assert.equal(stream.status, 200);
    const streamText = await stream.text();
    assert.match(streamText, /"reasoning_content":"思考"/);
    assert.match(streamText, /"content":"集成回答：glm-5.3"/);
    assert.match(streamText, /"finish_reason":"stop"/);
    assert.match(streamText, /data: \[DONE\]/);

    const tool = await loader.fetch(`${server.base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "chat",
        messages: [{ role: "user", content: "USE_TOOL 读文件" }],
        tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
      }),
    });
    const toolPayload = await tool.json();
    assert.equal(toolPayload.choices[0].finish_reason, "tool_calls");
    assert.equal(toolPayload.choices[0].message.tool_calls[0].function.name, "read");

    const agent = await loader.fetch(`${server.base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({
        model: "agent-glm-5.3",
        messages: [{ role: "user", content: "帮我执行任务" }],
        reasoning_effort: "max",
      }),
    });
    const agentPayload = await agent.json();
    assert.equal(agentPayload.choices[0].message.content, "Agent 集成回答：glm-5.3");
    assert.equal(backend.state.lastAgentChat.meta_data.chat_mode, "chat_agent");
    assert.equal(backend.state.lastAgentChat.meta_data.reasoning_effort, "max");
    assert.equal(backend.state.lastAgentChat.meta_data.selected_model, "glm-5.3");
    assert.equal(backend.state.lastAgentChat.meta_data.is_networking, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(backend.state.lastAgentDelete, { conversation_ids: ["conv-agent-integration"] });

    const usage = await plugin.auth.usage(async () => auth);
    assert.equal(usage.user, "集成测试用户");
    assert.equal(usage.balance, "1888 积分");
    assert.equal(usage.windows[0].balance, 1888);
    assert.equal(usage.plan, "VIP");
    assert.equal(usage.signIn, "kept");

    const firstCheckin = await plugin.auth.checkin(async () => auth);
    assert.equal(firstCheckin.outcome, "claimed");
    assert.equal(firstCheckin.credit, 15);
    const secondCheckin = await plugin.auth.checkin(async () => auth);
    assert.equal(secondCheckin.outcome, "done");

    const rotated = await plugin.auth.refresh({ ...auth, expires: Date.now() + 1000 });
    assert.equal(rotated.refresh, backend.state.refresh);
    assert.equal(rotated.metadata.deviceId, result.metadata.deviceId);

    // 账号过期/刷新被拒：服务端拒绝旧 access 后 loader 应返回 expired
    backend.state.access = "changed-access-token-not-matching";
    const stale = await loader.fetch(`${server.base}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
    });
    // 401 → 刷新成功 → 重放（上游仍用新 access 校验通过）
    assert.equal(stale.status, 200);
  } finally {
    await server.close();
  }
});

test("开放平台端到端：本地 HTTP 上游 → API Key 登录 → 请求映射转发 → 流式透传 → 额度", async () => {
  const seen = [];
  const server = await startServer(({ req, res, url, body }) => {
    seen.push({ method: req.method, pathname: url.pathname, headers: req.headers, body });
    if (url.pathname === "/api/paas/v4/models") {
      if (req.headers.authorization !== "Bearer sk-integration-key-123456") {
        return sendJson(res, { error: { code: "1001", message: "令牌无效" } }, 401);
      }
      return sendJson(res, { object: "list", data: [] });
    }
    if (url.pathname === "/api/paas/v4/chat/completions") {
      if (req.headers.authorization !== "Bearer sk-integration-key-123456") {
        return sendJson(res, { error: { code: "1001", message: "令牌无效" } }, 401);
      }
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, "glm-5.4");
      assert.equal(parsed.thinking.type, "enabled");
      assert.equal(parsed.reasoning_effort, "max");
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (url.pathname === "/api/biz/account/query-customer-account-report") {
      return sendJson(res, {
        code: 200,
        success: true,
        data: { balance: 20, availableBalance: 19.5, rechargeAmount: 20, giveAmount: 0, totalSpendAmount: 0.5 },
      });
    }
    if (url.pathname === "/api/monitor/usage/quota/limit") {
      return sendJson(res, {
        code: 200,
        data: {
          planName: "GLM Coding Plan",
          limits: [
            { type: "CREDIT_LIMIT", unit: 3, percentage: 10, currentValue: 1000, usage: 10000, remaining: 9000, nextResetTime: Date.now() + 1000 },
          ],
        },
      });
    }
    return sendJson(res, { error: "unexpected" }, 404);
  });
  try {
    const plugin = await ZhipuPlugin(
      {},
      { fetchImpl: globalThis.fetch, baseURL: `${server.base}/api/paas/v4` },
    );
    const method = plugin.auth.methods[0];
    const authorized = await method.authorize({ token: "sk-integration-key-123456" });
    assert.equal(authorized.type, "success");

    const loader = await plugin.auth.loader(async () => ({ type: "api", key: "sk-integration-key-123456" }));
    assert.equal(loader.baseURL, `${server.base}/api/paas/v4`);
    const response = await loader.fetch("https://open.bigmodel.cn/api/paas/v4/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer placeholder", cookie: ["ses", "sion=abc"].join("") },
      body: JSON.stringify({
        model: "zhipuai/glm-5.4",
        messages: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }],
        thinking: true,
        reasoning_effort: "xhigh",
        stream: true,
      }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /data: \[DONE\]/);
    const chatSeen = seen.find((item) => item.pathname === "/api/paas/v4/chat/completions");
    assert.equal(chatSeen.headers.authorization, "Bearer sk-integration-key-123456");
    assert.equal(chatSeen.headers.cookie, undefined);

    const usage = await plugin.auth.usage(async () => ({ type: "api", key: "sk-integration-key-123456" }));
    assert.equal(usage.signIn, "kept");
    assert.equal(usage.plan, "GLM Coding Plan");
    assert.equal(usage.windows.length, 2);
    assert.equal(usage.windows[0].name, "5 小时额度");
    const wallet = usage.windows.find((window) => window.name === "账户余额");
    assert.equal(wallet.balance, 19.5);
    assert.equal(wallet.aside, true);
    assert.match(usage.balance, /19\.50/);
  } finally {
    await server.close();
  }
});
