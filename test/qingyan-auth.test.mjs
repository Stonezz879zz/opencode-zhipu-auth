import test from "node:test";
import assert from "node:assert/strict";
import { ZhipuQingyanPlugin, _qingyan as q } from "../index.mjs";
import {
  fakeBrowserLauncher,
  hostClient,
  jsonResponse,
  jwt,
  makeQingyan,
  nowSeconds,
  sseResponse,
} from "./helpers.mjs";

const { BASE } = q;
const DEVICE = "0123456789abcdef0123456789abcdef";

function tokens(uid = "u-test", { accessExp = 3600, refreshExp = 86400, device = DEVICE, guest = false } = {}) {
  return {
    access: jwt({ uid, device_id: device, type: "access", is_guest: guest, exp: nowSeconds(accessExp) }),
    refresh: jwt({ uid, device_id: device, type: "refresh", is_guest: guest, exp: nowSeconds(refreshExp) }),
  };
}

function oauthAuth(uid = "u-test", extra = {}) {
  const pair = tokens(uid);
  return {
    type: "oauth",
    access: pair.access,
    refresh: pair.refresh,
    expires: Date.now() + 3_600_000,
    accountId: "测试账号",
    uid,
    metadata: { source: "qingyan-web", uid, deviceId: DEVICE },
    ...extra,
  };
}

function okFrames(text = "回答") {
  return [
    { status: "init", conversation_id: "conv-1", parts: [{ logic_id: "p1", status: "init", content: [{ type: "text", text: text.slice(0, 1) }] }] },
    { status: "finish", conversation_id: "conv-1", parts: [{ logic_id: "p1", status: "finish", content: [{ type: "text", text }] }] },
  ];
}

function backend({
  refresh,
  info,
  chat,
  models,
  deleteConversation,
  checkin,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const entry = {
      url: String(url),
      path,
      method: init.method ?? "GET",
      headers: new Headers(init.headers ?? {}),
      body: init.body,
      text: "",
    };
    calls.push(entry);
    let response;
    if (path.endsWith("/user/refresh")) {
      response = typeof refresh === "function" ? await refresh(entry) : refresh;
    } else if (path.endsWith("/user/info")) {
      response = typeof info === "function" ? await info(entry) : info;
    } else if (path.endsWith("/backend-api/assistant/stream")) {
      response = typeof chat === "function" ? await chat(entry) : chat;
    } else if (path.endsWith("/operation/detail")) {
      response = typeof models === "function" ? await models(entry) : models;
    } else if (path.endsWith("/conversation/bulk_delete")) {
      response =
        typeof deleteConversation === "function"
          ? await deleteConversation(entry)
          : deleteConversation ?? jsonResponse({ status: 0, result: null });
    } else if (path.endsWith("/daily_login_score")) {
      response = typeof checkin === "function" ? await checkin(entry) : checkin;
    } else {
      response = jsonResponse({ error: "unexpected " + path }, 500);
    }
    if (response === undefined) response = jsonResponse({ status: 0, result: {} });
    entry.text = response.clone ? await response.clone().text() : "";
    return response;
  };
  return { fetchImpl, calls };
}

test("粘贴 Cookie 登录校验 refresh_token 并返回可轮换的 OAuth 凭证", async () => {
  const pair = tokens("u2");
  const nextRefresh = jwt({ uid: "u2", device_id: DEVICE, type: "refresh", is_guest: false, exp: nowSeconds(86400) });
  const { fetchImpl, calls } = backend({
    refresh: () =>
      jsonResponse({
        status: 0,
        result: { access_token: pair.access, refresh_token: nextRefresh, user_id: "u2", is_guest: false },
      }),
    info: () =>
      jsonResponse({
        status: 0,
        result: {
          _id: "u2",
          nickname: "清言用户",
          phone: "138****0000",
          member_info: { left_score: "50.00", level: "vip", member_status: 2 },
        },
      }),
  });
  const plugin = await makeQingyan(fetchImpl);
  const method = plugin.auth.methods.find((item) => item.label.includes("粘贴"));
  assert.equal(method.type, "oauth");
  assert.match(method.prompts[0].validate("foo=bar"), /chatglm_refresh_token/);
  assert.equal(method.prompts[0].validate(`chatglm_refresh_token=${pair.refresh}`), undefined);

  const flow = await method.authorize({ cookie: `foo=bar; chatglm_refresh_token=${pair.refresh}` });
  assert.equal(flow.method, "auto");
  assert.equal(flow.opened, true);
  assert.match(flow.instructions, /验证/);
  const result = await flow.callback();
  assert.equal(result.type, "success");
  assert.equal(result.access, pair.access);
  assert.equal(result.refresh, nextRefresh);
  assert.equal(result.accountId, "清言用户");
  assert.equal(result.uid, "u2");
  assert.equal(result.email, "清言用户");
  assert.equal(result.metadata.source, "qingyan-web");
  assert.equal(result.metadata.uid, "u2");
  assert.equal(result.metadata.deviceId, DEVICE);
  assert.equal(result.metadata.plan, "VIP");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].path, "/chatglm/user-api/user/refresh");
  assert.equal(calls[1].path, "/chatglm/user-api/user/info");
  assert.equal(calls[1].headers.get("authorization"), `Bearer ${pair.access}`);
});

test("粘贴登录拒绝缺少 refresh_token、访客令牌与访客账号", async () => {
  const plugin = await makeQingyan(async (url) => jsonResponse({ status: 0, result: {} }));
  const method = plugin.auth.methods.find((item) => item.label.includes("粘贴"));

  const missing = await method.authorize({ cookie: "not-a-cookie" });
  const missingResult = await missing.callback();
  assert.equal(missingResult.type, "failed");
  assert.match(missingResult.error, /chatglm_refresh_token/);

  const guest = jwt({ uid: "g", device_id: DEVICE, type: "refresh", is_guest: true, exp: nowSeconds(86400) });
  const guestFlow = await method.authorize({ cookie: `chatglm_refresh_token=${guest}` });
  const guestResult = await guestFlow.callback();
  assert.equal(guestResult.type, "failed");
  assert.match(guestResult.error, /访客/);

  const real = tokens("u8");
  const { fetchImpl, calls } = backend({
    refresh: () =>
      jsonResponse({ status: 0, result: { access_token: real.access, refresh_token: real.refresh, user_id: "u8", is_guest: false } }),
    info: () => jsonResponse({ status: 0, result: { _id: "u8", nickname: "访客_x", is_guest: true } }),
  });
  const plugin2 = await makeQingyan(fetchImpl);
  const method2 = plugin2.auth.methods.find((item) => item.label.includes("粘贴"));
  const flow2 = await method2.authorize({ cookie: `chatglm_refresh_token=${real.refresh}` });
  const result2 = await flow2.callback();
  assert.equal(result2.type, "failed");
  assert.match(result2.error, /访客/);
  assert.equal(calls.length, 2);
});

test("auth.refresh 交回轮换后的令牌；刷新被拒抛出 signIn=expired；非 OAuth 返回 undefined", async () => {
  const pair = tokens("u3");
  const rotated = jwt({ uid: "u3", device_id: DEVICE, type: "refresh", is_guest: false, exp: nowSeconds(172800) });
  const plugin = await makeQingyan(async () =>
    jsonResponse({ status: 0, result: { access_token: pair.access, refresh_token: rotated, user_id: "u3", is_guest: false } }),
  );
  const renewed = await plugin.auth.refresh({
    type: "oauth",
    access: "old-access-0123456789",
    refresh: pair.refresh,
    expires: Date.now() + 1000,
    accountId: "用户",
    uid: "u3",
    metadata: { deviceId: DEVICE },
  });
  assert.equal(renewed.access, pair.access);
  assert.equal(renewed.refresh, rotated);
  assert.equal(renewed.expires > Date.now(), true);
  assert.equal(renewed.metadata.deviceId, DEVICE);
  assert.equal(renewed.accountId, "用户");
  assert.equal("type" in renewed, false);

  const rejected = await makeQingyan(async () => jsonResponse({ status: 40012, message: "bad request" }, 400));
  await assert.rejects(
    () =>
      rejected.auth.refresh({
        type: "oauth",
        access: "old-access-0123456789",
        refresh: pair.refresh,
        expires: Date.now() + 1000,
      }),
    (error) => error?.signIn === "expired" && error?.kind === "auth",
  );
  assert.equal(await plugin.auth.refresh({ type: "api", key: "k" }), undefined);
  assert.equal(plugin.auth.rotating, true);
  assert.equal(plugin.auth.refreshLead, 600_000);
  assert.equal(plugin.auth.maxConcurrency, 1);
});

test("loader 遇到 401 在账号锁内续期一次、保存轮换令牌并带上 WAF Cookie 重放", async () => {
  const oldPair = tokens("u9");
  const newPair = tokens("u9", { accessExp: 7200, refreshExp: 172800 });
  const host = hostClient({
    type: "oauth",
    access: oldPair.access,
    refresh: oldPair.refresh,
    expires: Date.now() + 3_600_000,
    accountId: "测试账号",
    uid: "u9",
    metadata: { source: "qingyan-web", uid: "u9", deviceId: DEVICE },
  });
  let refreshCalls = 0;
  let chatCalls = 0;
  const chatHeaders = [];
  const plugin = await ZhipuQingyanPlugin(
    { client: host.client },
    {
      baseURL: BASE,
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/user/refresh")) {
          refreshCalls += 1;
          const response = jsonResponse({
            status: 0,
            result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u9", is_guest: false },
          });
          response.headers.append("set-cookie", "acw_tc=refresh-waf; Path=/");
          return response;
        }
        if (path.endsWith("/backend-api/assistant/stream")) {
          chatHeaders.push(new Headers(init.headers));
          chatCalls += 1;
          if (chatCalls === 1) return jsonResponse({ status: 40103, message: "user needs login" }, 401);
          return sseResponse(okFrames("续期成功"));
        }
        return jsonResponse({ status: 0, result: null });
      },
    },
  );

  const loader = await plugin.auth.loader(async () => structuredClone(host.stored));
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "你好" }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "renewed");
  assert.equal((await response.json()).choices[0].message.content, "续期成功");
  assert.equal(refreshCalls, 1);
  assert.equal(chatCalls, 2);
  assert.equal(host.saves.length, 1);
  assert.equal(host.stored.access, newPair.access);
  assert.equal(host.stored.refresh, newPair.refresh);
  assert.equal(host.stored.metadata.deviceId, DEVICE);
  assert.equal(host.stored.accountId, "测试账号");

  const retryCookies = q.parseCookieHeader(chatHeaders[1].get("cookie"));
  assert.equal(retryCookies.acw_tc, "refresh-waf");
  assert.equal(retryCookies.chatglm_token, newPair.access);
  assert.equal(retryCookies.chatglm_refresh_token, newPair.refresh);
  assert.equal(retryCookies.chatglm_user_id, "u9");
  assert.equal(chatHeaders[1].get("x-device-id"), DEVICE);
});

test("令牌到期前主动续期，续期后成功响应标记 renewed；续期被拒则 expired", async () => {
  const oldPair = tokens("u7");
  const newPair = tokens("u7", { accessExp: 7200 });
  let refreshCalls = 0;
  let chatCalls = 0;
  const plugin = await makeQingyan(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/user/refresh")) {
      refreshCalls += 1;
      return jsonResponse({ status: 0, result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u7", is_guest: false } });
    }
    if (path.endsWith("/conversation/bulk_delete")) return jsonResponse({ status: 0, result: null });
    chatCalls += 1;
    return sseResponse(okFrames("ok"));
  });
  const dueAuth = oauthAuth("u7", { access: oldPair.access, refresh: oldPair.refresh, expires: Date.now() + 60_000 });
  const loader = await plugin.auth.loader(async () => dueAuth);
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "renewed");
  assert.equal(refreshCalls, 1);
  assert.equal(chatCalls, 1);

  const rejectedPlugin = await makeQingyan(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/user/refresh")) {
      return jsonResponse({ status: 40012, message: "bad request" }, 400);
    }
    return sseResponse(okFrames("never"));
  });
  const rejectedLoader = await rejectedPlugin.auth.loader(async () => dueAuth);
  const rejected = await rejectedLoader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get("x-magpie-sign-in"), "expired");
});

test("重放仍 401 标记 expired；刷新被拒标记 expired；无刷新令牌标记 expired", async () => {
  const oldPair = tokens("u10");
  const newPair = tokens("u10");
  const host = hostClient(oauthAuth("u10", { access: oldPair.access, refresh: oldPair.refresh }));
  let refreshCalls = 0;
  let chatCalls = 0;
  const plugin = await ZhipuQingyanPlugin(
    { client: host.client },
    {
      baseURL: BASE,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/user/refresh")) {
          refreshCalls += 1;
          return jsonResponse({ status: 0, result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u10", is_guest: false } });
        }
        chatCalls += 1;
        return jsonResponse({ status: 40103, message: "still rejected" }, 401);
      },
    },
  );
  const loader = await plugin.auth.loader(async () => structuredClone(host.stored));
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "你好" }] }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
  assert.equal(refreshCalls, 1);
  assert.equal(chatCalls, 2);

  const noRefresh = oauthAuth("u11", { refresh: "" });
  const plugin2 = await makeQingyan(async () => jsonResponse({ status: 40103, message: "needs login" }, 401));
  const loader2 = await plugin2.auth.loader(async () => noRefresh);
  const res2 = await loader2.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(res2.status, 401);
  assert.equal(res2.headers.get("x-magpie-sign-in"), "expired");
});

test("旧版宿主 auth.lock 不调用回调时仍能续期并保存（回退路径）", async () => {
  const oldPair = tokens("u12");
  const newPair = tokens("u12", { accessExp: 7200 });
  const host = hostClient(oauthAuth("u12", { access: oldPair.access, refresh: oldPair.refresh }), { lockCalls: false });
  let refreshCalls = 0;
  let chatCalls = 0;
  const plugin = await ZhipuQingyanPlugin(
    { client: host.client },
    {
      baseURL: BASE,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/user/refresh")) {
          refreshCalls += 1;
          return jsonResponse({ status: 0, result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u12", is_guest: false } });
        }
        if (path.endsWith("/conversation/bulk_delete")) return jsonResponse({ status: 0, result: null });
        chatCalls += 1;
        if (chatCalls === 1) return jsonResponse({ status: 40103, message: "expired" }, 401);
        return sseResponse(okFrames("fallback ok"));
      },
    },
  );
  const loader = await plugin.auth.loader(async () => structuredClone(host.stored));
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-magpie-sign-in"), "renewed");
  assert.equal((await response.json()).choices[0].message.content, "fallback ok");
  assert.equal(refreshCalls, 1);
  assert.equal(chatCalls, 2);
  assert.equal(host.saves.length, 1);
  assert.equal(host.stored.access, newPair.access);
});

test("usage 读取账号积分（不除以 100）、会员等级与 Token 百分比", async () => {
  const plugin = await makeQingyan(async (url) => {
    assert.equal(new URL(String(url)).pathname, "/chatglm/user-api/user/info");
    return jsonResponse({
      status: 0,
      result: {
        nickname: "小明",
        _id: "u1",
        member_info: { left_score: "1234.00", token_left_percent: "25%", level: "svip", member_status: 2 },
      },
    });
  });
  const usage = await plugin.auth.usage(async () => oauthAuth("u1"));
  assert.equal(usage.user, "小明");
  assert.equal(usage.balance, "1234 积分");
  assert.equal(usage.plan, "SVIP");
  assert.equal(usage.windows[0].balance, 1234);
  assert.equal(usage.windows[1].used, 75);
  assert.equal(usage.windows[1].remaining, 25);
  assert.equal(usage.signIn, "kept");
});

test("usage 在访问令牌过期时续期重试，无法续期/访客账号标记 expired，网络错误保持 kept", async () => {
  const oldPair = tokens("u13");
  const newPair = tokens("u13", { accessExp: 7200 });
  const host = hostClient(oauthAuth("u13", { access: oldPair.access, refresh: oldPair.refresh }));
  let infoCalls = 0;
  let refreshCalls = 0;
  const plugin = await ZhipuQingyanPlugin(
    { client: host.client },
    {
      baseURL: BASE,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/user/refresh")) {
          refreshCalls += 1;
          return jsonResponse({ status: 0, result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u13", is_guest: false } });
        }
        infoCalls += 1;
        if (infoCalls === 1) return jsonResponse({ status: 40103, message: "expired" }, 401);
        return jsonResponse({
          status: 0,
          result: { nickname: "续期用户", member_info: { left_score: "88.00" } },
        });
      },
    },
  );
  const renewed = await plugin.auth.usage(async () => structuredClone(host.stored));
  assert.equal(renewed.user, "续期用户");
  assert.equal(renewed.balance, "88 积分");
  assert.equal(renewed.signIn, "renewed");
  assert.equal(infoCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal(host.stored.access, newPair.access);

  const unrefreshable = await makeQingyan(async () => jsonResponse({ status: 40103, message: "needs login" }, 401));
  const expired = await unrefreshable.auth.usage(async () => ({
    type: "oauth",
    access: oldPair.access,
    refresh: "",
  }));
  assert.equal(expired.signIn, "expired");
  assert.match(expired.error, /登录|失效/);

  const rejected = await makeQingyan(async (url) => {
    if (new URL(String(url)).pathname.endsWith("/user/refresh")) {
      return jsonResponse({ status: 40012, message: "bad request" }, 400);
    }
    return jsonResponse({ status: 40103, message: "expired" }, 401);
  });
  const refused = await rejected.auth.usage(async () => oauthAuth("u14"));
  assert.equal(refused.signIn, "expired");

  const guestPlugin = await makeQingyan(async () =>
    jsonResponse({ status: 0, result: { _id: "g", nickname: "访客", is_guest: true } }),
  );
  const guest = await guestPlugin.auth.usage(async () => oauthAuth("u15"));
  assert.equal(guest.signIn, "expired");
  assert.match(guest.error, /访客/);

  const broken = await makeQingyan(async () => {
    throw new TypeError("connection refused");
  });
  const kept = await broken.auth.usage(async () => oauthAuth("u16"));
  assert.equal(kept.signIn, "kept");
  assert.deepEqual(kept.windows, []);
  assert.match(kept.error, /无法连接/);

  const anonymous = await broken.auth.usage(async () => undefined);
  assert.equal(anonymous.signIn, "expired");
});

test("provider.models 合并账号实时 main_chat 目录，且不丢弃内置模型", async () => {
  const calls = [];
  const plugin = await makeQingyan(async (url) => {
    const target = new URL(String(url));
    calls.push(`${target.pathname}${target.search}`);
    return jsonResponse({
      status: 0,
      result: {
        main_chat: {
          default: { guest: "glm-5.3-flash", vip: "glm-5.3" },
          models: [
            { display_name: "GLM-5.3", selected_model: "glm-5.3", reasoning_efforts: [{ effort: "" }, { effort: "thinking" }, { effort: "deep_thinking" }] },
            { display_name: "GLM-5.4", selected_model: "glm-5.4", reasoning_efforts: [{ effort: "" }, { effort: "thinking" }, { effort: "deep_thinking" }] },
          ],
        },
        coding_plan: { models: [{ display_name: "GLM-9", selected_model: "glm-9" }] },
      },
    });
  });
  const models = await plugin.provider.models({ api: BASE }, { auth: oauthAuth("u20") });
  assert.equal(models.chat.id, "chat");
  assert.equal(models.deep.id, "deep");
  assert.equal(models.chat.name, "清言网页 · 自动（积分）");
  assert.equal(models["glm-5.3"].variants.low.reasoningEffort, "low");
  assert.equal(models["glm-5.4"].name, "GLM-5.4（清言网页）");
  assert.equal(models["glm-5.4"].api.id, "glm-5.4");
  assert.equal(models["glm-5.4"].api.url, BASE);
  assert.equal(models["glm-9"], undefined);
  assert.equal(calls[0], "/chatglm/agent-api/operation/detail?tag=available_models_v2");
});

test("provider.models 实时目录失败时回退内置目录并标记 fellBack；认证失败抛出 expired", async () => {
  const fallbackPlugin = await makeQingyan(async () => jsonResponse({ error: "boom" }, 500));
  const fallback = await fallbackPlugin.provider.models({ api: BASE }, { auth: oauthAuth("u21") });
  assert.equal(fallback[Symbol.for("magpie.fellBack")], true);
  assert.match(fallback[Symbol.for("magpie.fellBackWhy")], /模型列表读取失败/);
  assert.equal(fallback.chat.id, "chat");

  const expiredPlugin = await makeQingyan(async () => jsonResponse({ status: 40102, message: "unauthorized" }, 401));
  await assert.rejects(
    () => expiredPlugin.provider.models({ api: BASE }, { auth: oauthAuth("u22") }),
    (error) => error?.signIn === "expired",
  );

  const offPlugin = await makeQingyan(async () => {
    throw new Error("should not be called");
  }, { useLiveModels: false });
  const off = await offPlugin.provider.models({ api: BASE }, { auth: oauthAuth("u23") });
  assert.deepEqual(Object.keys(off), ["chat", "glm-5.3-flash", "glm-5.3", "deep", "agent", "agent-glm-5.3-flash", "agent-glm-5.3", "agentmore", "agentmore-glm-5.3-flash", "agentmore-glm-5.3", "engine", "engine-glm-5.3-flash", "engine-glm-5.3"]);
  assert.equal(off[Symbol.for("magpie.fellBack")], undefined);

  const noAuth = await (await makeQingyan(async () => {
    throw new Error("no");
  })).provider.models({ api: BASE }, { auth: undefined });
  assert.equal(noAuth.chat.id, "chat");
});

test("provider.models 在访问令牌 401 时先续期再重试", async () => {
  const oldPair = tokens("u24");
  const newPair = tokens("u24", { accessExp: 7200 });
  const host = hostClient(oauthAuth("u24", { access: oldPair.access, refresh: oldPair.refresh }));
  let modelCalls = 0;
  const plugin = await ZhipuQingyanPlugin(
    { client: host.client },
    {
      baseURL: BASE,
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/user/refresh")) {
          return jsonResponse({ status: 0, result: { access_token: newPair.access, refresh_token: newPair.refresh, user_id: "u24", is_guest: false } });
        }
        modelCalls += 1;
        if (modelCalls === 1) return jsonResponse({ status: 40102, message: "expired" }, 401);
        return jsonResponse({
          status: 0,
          result: { main_chat: { models: [{ display_name: "GLM-5.5", selected_model: "glm-5.5", reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }] }] } },
        });
      },
    },
  );
  const models = await plugin.provider.models({ api: BASE }, { auth: structuredClone(host.stored) });
  assert.equal(models["glm-5.5"].name, "GLM-5.5（清言网页）");
  assert.equal(modelCalls, 2);
});

test("每日签到：成功领取积分、已签到、访客不适用与登录失效", async () => {
  let seen;
  const plugin = await makeQingyan(async (url, init) => {
    seen = { url: String(url), method: init.method, headers: new Headers(init.headers), body: init.body };
    return jsonResponse({ status: 0, result: { score: 20 } });
  });
  const claimed = await plugin.auth.checkin(async () => oauthAuth("u30"));
  assert.equal(claimed.outcome, "claimed");
  assert.equal(claimed.credit, 20);
  assert.match(claimed.message, /20/);
  assert.equal(typeof claimed.until, "number");
  assert.equal(claimed.signIn, "kept");
  assert.equal(seen.url, `${BASE}/chatglm/member-api/member/daily_login_score`);
  assert.equal(seen.method, "POST");
  assert.equal(seen.body, undefined);
  assert.match(seen.headers.get("content-type"), /application\/json/);
  assert.equal(seen.headers.get("authorization"), `Bearer ${oauthAuth("u30").access}`);

  const done = await (await makeQingyan(async () => jsonResponse({ status: 0, result: { score: 0 } }))).auth.checkin(async () => oauthAuth("u31"));
  assert.equal(done.outcome, "done");

  const already = await (await makeQingyan(async () => jsonResponse({ status: 400, message: "今日已签到" }, 400))).auth.checkin(async () => oauthAuth("u32"));
  assert.equal(already.outcome, "done");

  const guest = await (await makeQingyan(async () => jsonResponse({ status: 400, message: "访客账号不支持签到" }, 400))).auth.checkin(async () => oauthAuth("u33"));
  assert.equal(guest.outcome, "ineligible");

  const expired = await (await makeQingyan(async () => jsonResponse({ status: 40103, message: "user needs login" }, 401))).auth.checkin(async () => {
    const auth = oauthAuth("u34");
    auth.refresh = "";
    return auth;
  });
  assert.equal(expired.outcome, "failed");
  assert.equal(expired.signIn, "expired");

  const anonymous = await plugin.auth.checkin(async () => undefined);
  assert.equal(anonymous.outcome, "failed");
});

test("浏览器登录：忽略访客 Cookie，等待真实账号令牌后完成登录并清理浏览器", async () => {
  const pair = tokens("u40");
  let cookieCalls = 0;
  const launcher = fakeBrowserLauncher(() => {
    cookieCalls += 1;
    if (cookieCalls === 1) {
      const guest = jwt({ uid: "g1", device_id: DEVICE, type: "refresh", is_guest: true, exp: nowSeconds(86400) });
      return [
        { name: "chatglm_refresh_token", value: guest, domain: ".chatglm.cn", path: "/" },
        { name: "acw_tc", value: "browser-waf", domain: ".chatglm.cn", path: "/" },
      ];
    }
    return [
      { name: "chatglm_refresh_token", value: pair.refresh, domain: ".chatglm.cn", path: "/" },
      { name: "acw_tc", value: "browser-waf", domain: ".chatglm.cn", path: "/" },
      { name: "other", value: "x", domain: "example.com", path: "/" },
    ];
  });
  const chatHeaders = [];
  let refreshCalls = 0;
  const { fetchImpl } = backend({
    refresh: () => {
      refreshCalls += 1;
      return jsonResponse({ status: 0, result: { access_token: pair.access, refresh_token: pair.refresh, user_id: "u40", is_guest: false } });
    },
    info: () => jsonResponse({ status: 0, result: { _id: "u40", nickname: "浏览器用户", member_info: { left_score: "10", level: "vip", member_status: 2 } } }),
    chat: (entry) => {
      chatHeaders.push(entry.headers);
      return sseResponse(okFrames("来自浏览器登录"));
    },
  });
  const plugin = await ZhipuQingyanPlugin(
    {},
    { fetchImpl, browserLauncher: launcher, browserPollMs: 250, browserLoginTimeoutMs: 30_000, baseURL: BASE },
  );
  const method = plugin.auth.methods[0];
  const flow = await method.authorize(undefined, {});
  assert.equal(flow.opened, true);
  assert.equal(flow.method, "auto");
  assert.match(flow.instructions, /浏览器/);
  assert.equal(launcher.state.launches.length, 1);
  assert.equal(launcher.state.launches[0].loginUrl, `${BASE}/`);
  const result = await flow.callback();
  assert.equal(result.type, "success");
  assert.equal(result.accountId, "浏览器用户");
  assert.equal(result.uid, "u40");
  assert.equal(result.metadata.plan, "VIP");
  assert.equal(launcher.state.closes, 1);
  assert.equal(refreshCalls, 1, "访客令牌已被跳过，不应触发刷新请求");

  // 登录成功后保留登录窗口中的 WAF Cookie
  const loader = await plugin.auth.loader(async () => ({ ...result, type: "oauth" }));
  const response = await loader.fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "chat", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  const sentCookies = q.parseCookieHeader(chatHeaders[0].get("cookie"));
  assert.equal(sentCookies.acw_tc, "browser-waf");
  assert.equal(sentCookies.other, undefined);
  assert.equal(chatHeaders[0].get("x-device-id"), DEVICE);
});

test("浏览器登录：窗口关闭、取消、启动失败与再次登录取消旧会话", async () => {
  // 启动失败
  const failing = await makeQingyan(async () => jsonResponse({}), {
    browserLauncher: async () => {
      throw new Error("找不到可用的系统 Chromium 浏览器");
    },
  });
  const failed = await failing.auth.methods[0].authorize(undefined, {});
  assert.equal(failed.type, "failed");
  assert.match(failed.error, /浏览器/);

  // 窗口在登录前被关闭
  const closedLauncher = fakeBrowserLauncher([], { alive: true });
  const closedPlugin = await makeQingyan(async () => jsonResponse({}), {
    browserLauncher: async (args) => {
      const session = await closedLauncher(args);
      return {
        ...session,
        isAlive: () => false,
        async cookies() {
          return [];
        },
      };
    },
    browserPollMs: 250,
    browserLoginTimeoutMs: 30_000,
  });
  const closedFlow = await closedPlugin.auth.methods[0].authorize(undefined, {});
  const closedResult = await closedFlow.callback();
  assert.equal(closedResult.type, "failed");
  assert.match(closedResult.error, /窗口已关闭/);
  assert.equal(closedLauncher.state.closes, 1);

  // 用户取消
  const cancelLauncher = fakeBrowserLauncher([]);
  const cancelPlugin = await makeQingyan(async () => jsonResponse({}), {
    browserLauncher: cancelLauncher,
    browserPollMs: 250,
    browserLoginTimeoutMs: 30_000,
  });
  const cancelFlow = await cancelPlugin.auth.methods[0].authorize(undefined, {});
  const controller = new AbortController();
  controller.abort();
  const cancelled = await cancelFlow.callback(undefined, { signal: controller.signal });
  assert.equal(cancelled.type, "failed");
  assert.match(cancelled.error, /取消/);
  assert.equal(cancelLauncher.state.closes, 1);

  // 第二次登录取消第一次的浏览器会话
  const sessions = [];
  const replacePlugin = await makeQingyan(async () => jsonResponse({}), {
    browserLauncher: async (args) => {
      const launcher = fakeBrowserLauncher([]);
      const session = await launcher(args);
      sessions.push({ launcher, session });
      return session;
    },
    browserPollMs: 250,
    browserLoginTimeoutMs: 30_000,
  });
  const firstFlow = await replacePlugin.auth.methods[0].authorize(undefined, {});
  const firstCallback = firstFlow.callback().catch((error) => ({ error }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const secondFlow = await replacePlugin.auth.methods[0].authorize(undefined, {});
  const firstResult = await firstCallback;
  assert.equal(firstResult.type, "failed");
  assert.match(firstResult.error, /取消|窗口/);
  assert.equal(sessions[0].launcher.state.closes, 1);
  assert.equal(sessions[1].launcher.state.closes, 0);
  // 清理第二次会话
  const controller2 = new AbortController();
  controller2.abort();
  await secondFlow.callback(undefined, { signal: controller2.signal });
});

test("harvestBrowserCookies：只使用非访客令牌，超时会带上访客状态说明", async () => {
  const guest = jwt({ uid: "g2", device_id: DEVICE, type: "refresh", is_guest: true, exp: nowSeconds(86400) });
  let validateCalls = 0;
  await assert.rejects(
    () =>
      q.harvestBrowserCookies({
        baseURL: BASE,
        timeoutMs: 60,
        pollMs: 10,
        session: {
          async cookies() {
            return [{ name: "chatglm_refresh_token", value: guest, domain: ".chatglm.cn", path: "/" }];
          },
          isAlive: () => true,
        },
        validate: async () => {
          validateCalls += 1;
          return { result: { type: "success" } };
        },
      }),
    (error) => /超时/.test(error.message) && /访客/.test(error.message),
  );
  assert.equal(validateCalls, 0);

  const real = tokens("u41");
  let validated = null;
  const result = await q.harvestBrowserCookies({
    baseURL: BASE,
    timeoutMs: 500,
    pollMs: 10,
    session: {
      async cookies() {
        return [
          { name: "chatglm_refresh_token", value: real.refresh, domain: ".chatglm.cn", path: "/" },
          { name: "acw_tc", value: "waf", domain: ".chatglm.cn", path: "/" },
        ];
      },
      isAlive: () => true,
    },
    validate: async (input) => {
      validated = input;
      return { result: { type: "success", access: real.access, refresh: real.refresh }, jar: "jar" };
    },
  });
  assert.equal(result.result.type, "success");
  assert.equal(validated.refreshToken, real.refresh);
  assert.match(validated.cookieHeader, /acw_tc=waf/);
});

test("auth.options 声明与 package.json 默认开关一致", async () => {
  const plugin = await makeQingyan(async () => jsonResponse({}));
  const options = plugin.auth.options;
  assert.deepEqual(options.map((item) => item.key), ["use_live_models", "auto_delete_conversations"]);
  assert.equal(options.every((item) => item.default === true && typeof item.label === "string"), true);
});
