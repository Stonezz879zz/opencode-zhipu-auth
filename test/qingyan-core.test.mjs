import test from "node:test";
import assert from "node:assert/strict";
import { ZhipuQingyanPlugin, _qingyan as q } from "../index.mjs";
import { jsonResponse, jwt, nowSeconds } from "./helpers.mjs";

const { ID, BASE, DEFAULT_ASSISTANT_ID, SIGN_SECRET, MODEL_SPECS } = q;

function guestJwt() {
  return jwt({ uid: "guest-1", device_id: "0123456789abcdef0123456789abcdef", type: "refresh", is_guest: true, exp: nowSeconds(86400) });
}

function realJwt(payload = {}) {
  return jwt({
    uid: "u-real",
    device_id: "0123456789abcdef0123456789abcdef",
    type: "refresh",
    is_guest: false,
    exp: nowSeconds(86400),
    ...payload,
  });
}

test("config 注册 zhipu-qingyan 网页版供应商并保留用户配置", async () => {
  const plugin = await ZhipuQingyanPlugin({}, { fetchImpl: async () => jsonResponse({}) });
  const cfg = { provider: {} };
  await plugin.config(cfg);
  const provider = cfg.provider[ID];
  assert.equal(provider.name, "智谱清言（网页版 · 积分）");
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(provider.api, BASE);
  assert.equal(provider.website, "https://chatglm.cn/");
  assert.deepEqual(Object.keys(provider.models), ["chat", "glm-5.3-flash", "glm-5.3", "deep", "agent", "agent-glm-5.3-flash", "agent-glm-5.3", "agentmore", "agentmore-glm-5.3-flash", "agentmore-glm-5.3", "engine", "engine-glm-5.3-flash", "engine-glm-5.3"]);
  assert.equal(provider.models.agent.mode, undefined);
  assert.equal(provider.models.agent.tool_call, true);
  assert.equal(provider.models["agent-glm-5.3"].tool_call, true);
  assert.equal(provider.models.engine.tool_call, true);
  assert.equal(provider.models.chat.tool_call, true);
  assert.equal(provider.models.deep.tool_call, false);
  assert.deepEqual(provider.models.chat.capabilities.interleaved, { field: "reasoning_content" });
  assert.deepEqual(provider.models.chat.variants.high, { reasoningEffort: "high" });
  assert.deepEqual(provider.models.chat.reasoning_options, [{ type: "effort", values: ["low", "high", "max"] }]);
  assert.equal(provider.models.chat.limit.context, 128_000);

  const mine = { name: "我的清言", models: {} };
  const kept = { provider: { [ID]: mine } };
  await plugin.config(kept);
  assert.equal(kept.provider[ID], mine);
});

test("签名：时间戳校验位、固定向量与 32 位 nonce", () => {
  const vector = q.generateSign(1790732179905, "75988225830f4d93b6702dcd0a2e9baf");
  assert.equal(vector.timestamp, "1790732179905");
  assert.equal(vector.nonce, "75988225830f4d93b6702dcd0a2e9baf");
  assert.equal(vector.sign, "a32ee7a2876ad44e6658475f0a7c69eb");

  // 倒数第二位被替换为校验位，使全部数字之和 ≡ 0 (mod 10)
  const ts = q.signedTimestamp(1798000000123);
  assert.equal(ts, "1798000000193");
  assert.equal(ts.length, 13);
  // 与网页客户端一致：(各位之和 - 倒数第二位) % 10 替换倒数第二位
  const digits = "1798000000123".split("").map(Number);
  const expected = (digits.reduce((sum, digit) => sum + digit, 0) - digits[11]) % 10;
  assert.equal(ts[11], String(expected));
  assert.equal(ts.slice(0, 11), "17980000001");
  assert.equal(ts.slice(12), "3");

  const generated = q.generateSign(1790732179905);
  assert.match(generated.nonce, /^[0-9a-f]{32}$/);
  assert.equal(generated.sign, q.generateSign(1790732179905, generated.nonce).sign);
});

test("X-Device-Id 只接受 32 位 hex 或 UUID；非法值会生成新的合法设备号", () => {
  assert.equal(q.normalizeDeviceId("0123456789abcdef0123456789abcdef"), "0123456789abcdef0123456789abcdef");
  assert.equal(q.normalizeDeviceId("550e8400-e29b-41d4-a716-446655440000"), "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(q.normalizeDeviceId("abc"), "");
  assert.equal(q.normalizeDeviceId("devtest"), "");
  assert.equal(q.normalizeDeviceId(""), "");
  assert.match(q.resolveDeviceId("bad"), /^[0-9a-f]{32}$/);
  assert.match(q.newDeviceId(), /^[0-9a-f]{32}$/);
});

test("webHeaders 携带当前网页客户端请求头、签名与设备号", () => {
  const headers = q.webHeaders({
    baseURL: BASE,
    token: "access-123",
    deviceId: "0123456789abcdef0123456789abcdef",
    cookie: "chatglm_token=access-123; acw_tc=waf",
    contentType: "application/json;charset=UTF-8",
    accept: "text/event-stream",
    now: 1790732179905,
  });
  assert.equal(headers["App-Name"], "chatglm");
  assert.equal(headers["X-App-Platform"], "pc");
  assert.equal(headers["X-App-Version"], "0.0.1");
  assert.equal(headers.Origin, BASE);
  assert.equal(headers.Referer, `${BASE}/`);
  assert.equal(headers.Accept, "text/event-stream");
  assert.equal(headers["Content-Type"], "application/json;charset=UTF-8");
  assert.equal(headers["X-Device-Id"], "0123456789abcdef0123456789abcdef");
  assert.match(headers["X-Request-Id"], /^[0-9a-f]{32}$/);
  assert.match(headers["X-Nonce"], /^[0-9a-f]{32}$/);
  assert.equal(headers["X-Timestamp"], "1790732179905");
  assert.equal(headers["X-Sign"], q.md5(`1790732179905-${headers["X-Nonce"]}-${SIGN_SECRET}`));
  assert.equal(headers.Authorization, "Bearer access-123");
  assert.match(headers.Cookie, /chatglm_token=access-123/);
  assert.match(headers.Cookie, /acw_tc=waf/);
});

test("Cookie Jar 保留 WAF 链路、清理过期 Cookie、业务 Cookie 由令牌生成", () => {
  const jar = q.createCookieJar({ seed: "Cookie: browser_waf=seed" });
  const response = new Response("ok");
  response.headers.append("set-cookie", "acw_tc=waf-one; Path=/; HttpOnly");
  response.headers.append("set-cookie", "remove_me=value; Path=/");
  response.headers.append("set-cookie", "remove_me=; Max-Age=0; Path=/");
  response.headers.append("set-cookie", "old_cookie=value; Expires=Wed, 01 Jan 2020 00:00:00 GMT");
  response.headers.append("set-cookie", "chatglm_token=fake-server-token; Path=/");
  jar.absorb(response);

  const cookies = q.parseCookieHeader(
    jar.header({ accessToken: "access-one", refreshToken: "refresh-one", userId: "user-one" }),
  );
  assert.equal(cookies.browser_waf, "seed");
  assert.equal(cookies.acw_tc, "waf-one");
  assert.equal(cookies.remove_me, undefined);
  assert.equal(cookies.old_cookie, undefined);
  assert.equal(cookies.chatglm_token, "access-one");
  assert.equal(cookies.chatglm_refresh_token, "refresh-one");
  assert.equal(cookies.chatglm_user_id, "user-one");
});

test("cookiesForHost 只保留本域/父域未过期 Cookie 且同名取更具体域名", () => {
  const now = Date.now();
  const list = [
    { name: "a", value: "root", domain: ".chatglm.cn", path: "/" },
    { name: "a", value: "host", domain: "chatglm.cn", path: "/" },
    { name: "b", value: "expired", domain: "chatglm.cn", path: "/", expires: (now - 10_000) / 1000 },
    { name: "c", value: "other", domain: "example.com", path: "/" },
    { name: "d", value: "ok", domain: ".chatglm.cn", path: "/", httpOnly: true },
  ];
  const filtered = q.cookiesForHost(list, BASE, { now });
  assert.deepEqual(filtered.map((c) => `${c.name}=${c.value}`), ["a=host", "d=ok"]);
});

test("凭证解析支持整条 Cookie、裸令牌、Bearer、JSON 与浏览器 Cookie 数组", () => {
  const refresh = realJwt();
  const access = jwt({ uid: "u-real", device_id: "0123456789abcdef0123456789abcdef", type: "access", exp: nowSeconds(3600) });

  const fromHeader = q.credentialsFromInput(`foo=bar; chatglm_refresh_token=${refresh}; chatglm_user_id=u-real`);
  assert.equal(fromHeader.refresh, refresh);
  assert.equal(fromHeader.userId, "u-real");
  assert.equal(fromHeader.deviceId, "0123456789abcdef0123456789abcdef");
  assert.equal(q.refreshTokenFromInput(`foo=bar; chatglm_refresh_token=${refresh}`), refresh);
  assert.equal(q.refreshTokenFromInput(refresh), refresh);
  assert.equal(q.refreshTokenFromInput(`Bearer ${refresh}`), refresh);
  assert.equal(q.refreshTokenFromInput(JSON.stringify({ refresh_token: refresh })), refresh);
  assert.equal(q.refreshTokenFromInput("foo=bar"), "");
  assert.equal(q.refreshTokenFromInput("<not a token>"), "");

  const fromJson = q.credentialsFromInput(
    JSON.stringify({
      cookies: [
        { name: "browser_waf", value: "waf-7" },
        { name: "chatglm_token", value: access },
        { name: "chatglm_refresh_token", value: refresh },
      ],
    }),
  );
  assert.equal(fromJson.access, access);
  assert.equal(fromJson.refresh, refresh);
  assert.equal(fromJson.userId, "u-real");

  const fromArray = q.credentialsFromInput([
    { name: "chatglm_refresh_token", value: refresh, domain: "chatglm.cn" },
    { name: "acw_tc", value: "waf-array", domain: ".chatglm.cn" },
  ]);
  assert.equal(fromArray.refresh, refresh);
  assert.match(q.cookieSeedFromInput([{ name: "acw_tc", value: "waf-array" }]), /acw_tc=waf-array/);
});

test("refreshCredential 轮换刷新令牌并发送签名头、设备号与 Cookie", async () => {
  const oldRefresh = realJwt({ uid: "u0" });
  const newAccess = jwt({ uid: "u1", device_id: "0123456789abcdef0123456789abcdef", type: "access", exp: nowSeconds(7200) });
  const nextRefresh = realJwt({ uid: "u1" });
  const seen = [];
  const credential = await q.refreshCredential(oldRefresh, {
    baseURL: BASE,
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return jsonResponse({
        status: 0,
        result: { access_token: newAccess, refresh_token: nextRefresh, user_id: "u1", is_guest: false },
      });
    },
  });
  assert.equal(credential.access, newAccess);
  assert.equal(credential.refresh, nextRefresh);
  assert.equal(credential.userId, "u1");
  assert.equal(credential.deviceId, "0123456789abcdef0123456789abcdef");
  assert.equal(credential.isGuest, false);
  assert.equal(seen[0].url, `${BASE}/chatglm/user-api/user/refresh`);
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.body, "{}");

  const headers = new Headers(seen[0].init.headers);
  assert.equal(headers.get("authorization"), `Bearer ${oldRefresh}`);
  assert.equal(headers.get("app-name"), "chatglm");
  assert.equal(headers.get("x-app-platform"), "pc");
  assert.equal(headers.get("x-app-version"), "0.0.1");
  assert.equal(headers.get("x-device-id"), "0123456789abcdef0123456789abcdef");
  assert.match(headers.get("x-nonce"), /^[0-9a-f]{32}$/);
  assert.match(headers.get("x-timestamp"), /^\d{13}$/);
  assert.equal(headers.get("x-sign"), q.generateSign(Number(headers.get("x-timestamp")), headers.get("x-nonce")).sign);
  const sentCookies = q.parseCookieHeader(headers.get("cookie"));
  assert.equal(sentCookies.chatglm_refresh_token, oldRefresh);
  assert.match(headers.get("content-type"), /application\/json;charset=UTF-8/);
});

test("refreshCredential 拒绝访客令牌与访客刷新结果，不把访客当真实账号", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      q.refreshCredential(guestJwt(), {
        baseURL: BASE,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({ status: 0, result: {} });
        },
      }),
    (error) => error?.kind === "auth" && error?.signIn === "expired" && /访客/.test(error.message),
  );
  assert.equal(calls, 0);

  await assert.rejects(
    () =>
      q.refreshCredential(realJwt(), {
        baseURL: BASE,
        fetchImpl: async () =>
          jsonResponse({
            status: 0,
            result: { access_token: jwt({ exp: 9_999_999_999 }), refresh_token: realJwt(), is_guest: true },
          }),
      }),
    /访客/,
  );
});

test("刷新被拒绝（HTTP 400/40012、401/40102）标记 expired，限流 429 保持 kept", async () => {
  for (const [status, body] of [
    [400, { status: 40012, message: "bad request(40012)" }],
    [400, { status: 40012, message: "bad request(40012)", result: null }],
    [401, { status: 40102, message: "unauthorized user(40102)" }],
    [403, { message: "forbidden" }],
  ]) {
    await assert.rejects(
      () =>
        q.refreshCredential(realJwt(), {
          baseURL: BASE,
          fetchImpl: async () => jsonResponse(body, status),
        }),
      (error) => error instanceof q.QingyanError && error.kind === "auth" && error.signIn === "expired",
      `status ${status}`,
    );
  }
  await assert.rejects(
    () =>
      q.refreshCredential(realJwt(), {
        baseURL: BASE,
        fetchImpl: async () => jsonResponse({ status: 429, message: "too many" }, 429),
      }),
    (error) => error instanceof q.QingyanError && error.kind === "rate_limit" && error.signIn === "kept",
  );
  await assert.rejects(
    () =>
      q.refreshCredential(realJwt(), {
        baseURL: BASE,
        fetchImpl: async () => {
          throw new TypeError("connection refused");
        },
      }),
    (error) => error instanceof q.QingyanError && error.kind === "transport" && error.code === "upstream_unreachable",
  );
});

test("usageFromUserInfo：left_score 单位就是积分（不除以 100），并带会员等级与 Token 额度", () => {
  const usage = q.usageFromUserInfo({
    nickname: "测试用户",
    _id: "u1",
    member_info: {
      left_score: "2000.00",
      token_left_percent: "82%",
      level: "vip",
      member_status: 2,
      member_expiration_time: 1_800_000_000,
    },
  });
  assert.equal(usage.user, "测试用户");
  assert.equal(usage.balance, "2000 积分");
  assert.equal(usage.plan, "VIP");
  assert.equal(usage.until, new Date(1_800_000_000_000).toISOString());
  assert.equal(usage.signIn, "kept");
  assert.deepEqual(usage.windows[0], {
    name: "积分余额",
    balance: 2000,
    unit: "积分",
    display: "2000 积分",
  });
  assert.equal(usage.windows[1].used, 18);
  assert.equal(usage.windows[1].remaining, 82);
  assert.equal(usage.windows[1].aside, true);

  const fractional = q.usageFromUserInfo({ nickname: "小数", member_info: { left_score: "1234.56", token_usage_percent: "25%" } });
  assert.equal(fractional.windows[0].balance, 1234.56);
  assert.equal(fractional.windows[1].used, 25);
  assert.equal(fractional.windows[1].remaining, 75);
  assert.equal(fractional.plan, "非会员");

  const guest = q.usageFromUserInfo({ nickname: "访客", is_guest: true });
  assert.deepEqual(guest.windows, []);
  assert.equal(q.planLabel({ member_info: { level: "svip", member_status: 2 } }), "SVIP");
  assert.equal(q.planLabel({ member_info: { level: "vip", member_status: 1 } }), "VIP（已过期）");
  assert.equal(q.planLabel({}), "");
});

test("模型解析：v2 只取 main_chat 场景，思考档位归一为 low/high/max", () => {
  const v2 = {
    main_chat: {
      default: { guest: "glm-5.3-flash", vip: "glm-5.3" },
      models: [
        {
          display_name: "GLM-5.3",
          selected_model: "glm-5.3",
          description: "",
          reasoning_efforts: [
            { effort: "", display_name: "快速" },
            { effort: "thinking", display_name: "深度" },
            { effort: "deep_thinking", display_name: "极致" },
          ],
        },
        {
          display_name: "GLM-5.3-Flash",
          selected_model: "glm-5.3-flash",
          am_description: "积分消耗大幅降低",
          reasoning_efforts: [
            { effort: "", display_name: "快速" },
            { effort: "thinking", display_name: "深度" },
          ],
        },
        { display_name: "Hidden", selected_model: "glm-hidden", chat_switch: false },
        { display_name: "No id", selected_model: "" },
      ],
    },
    coding_plan: {
      models: [
        {
          display_name: "GLM-5.4",
          selected_model: "glm-5.4",
          reasoning_efforts: [{ effort: "low" }, { effort: "high" }, { effort: "max" }],
        },
      ],
    },
    agentmore: {
      models: [{ display_name: "GLM-99", selected_model: "glm-99", reasoning_efforts: [{ effort: "max" }] }],
    },
  };
  const live = q.liveModelsFromV2(v2);
  assert.deepEqual(Object.keys(live).sort(), ["glm-5.3", "glm-5.3-flash"]);
  assert.equal(live["glm-5.3"].selectedModel, "glm-5.3");
  assert.deepEqual(live["glm-5.3"].efforts, ["low", "high", "max"]);
  assert.deepEqual(live["glm-5.3-flash"].efforts, ["low", "high"]);
  assert.match(live["glm-5.3-flash"].description, /积分消耗大幅降低/);
  assert.deepEqual(q.liveModelsFromV2({ coding_plan: v2.coding_plan }), {});

  const v1 = q.liveModelsFromV1({
    models: [
      {
        display_name: "GLM-5.4",
        selected_model: "glm-5.4",
        reasoning_efforts: [
          { am_effort: "low", effort: "" },
          { am_effort: "high", effort: "thinking" },
          { am_effort: "max", effort: "deep_thinking" },
        ],
      },
      { display_name: "Off", selected_model: "glm-off", chat_switch: false },
    ],
  });
  assert.deepEqual(Object.keys(v1), ["glm-5.4"]);
  assert.deepEqual(v1["glm-5.4"].efforts, ["low", "high", "max"]);
});

test("模型合并保留内置 chat/deep、实时更新同名模型思考档位、追加账号独有模型", () => {
  const live = {
    "glm-5.3": { ...MODEL_SPECS[2], selectedModel: "glm-5.3", efforts: ["low", "high"] },
    "glm-5.3-flash": { ...MODEL_SPECS[1], selectedModel: "glm-5.3-flash", efforts: ["low", "high", "max"] },
    "glm-5.4": { ...MODEL_SPECS[0], id: "glm-5.4", name: "GLM-5.4（清言网页）", selectedModel: "glm-5.4", efforts: ["low", "high", "max"] },
    deep: { ...MODEL_SPECS[0], id: "deep", name: "覆盖 deep", selectedModel: "deep" },
    chat: { ...MODEL_SPECS[0], id: "chat", name: "覆盖 chat", selectedModel: "chat" },
  };
  const merged = q.mergeModelSpecs(MODEL_SPECS, live);
  assert.deepEqual(merged.map((spec) => spec.id), [
    "chat", "glm-5.3-flash", "glm-5.3", "deep",
    "agent", "agent-glm-5.3-flash", "agent-glm-5.3",
    "agentmore", "agentmore-glm-5.3-flash", "agentmore-glm-5.3",
    "engine", "engine-glm-5.3-flash", "engine-glm-5.3",
    "glm-5.4",
  ]);
  assert.deepEqual(merged.find((spec) => spec.id === "glm-5.3").efforts, ["low", "high"]);
  assert.notEqual(merged.find((spec) => spec.id === "chat").name, "覆盖 chat");
  assert.notEqual(merged.find((spec) => spec.id === "deep").name, "覆盖 deep");
  assert.equal(merged.find((spec) => spec.id === "glm-5.4").name, "GLM-5.4（清言网页）");

  const providerModels = q.providerModelsFromSpecs(merged, BASE);
  assert.equal(providerModels["glm-5.3"].api.id, "glm-5.3");
  assert.equal(providerModels["glm-5.3"].api.url, BASE);
  assert.equal(providerModels["glm-5.3"].capabilities.toolcall, true);
  assert.equal(providerModels.deep.capabilities.toolcall, false);
  assert.equal(providerModels.chat.capabilities.interleaved.field, "reasoning_content");

  assert.equal(q.specForModel("zhipu-qingyan/glm-5.3").selectedModel, "glm-5.3");
  assert.equal(q.specForModel("chat").selectedModel, "");
  assert.equal(q.specForModel("glm-5.4").selectedModel, "glm-5.4");
});

test("对话转写保留多轮上下文、工具调用过程与工具结果", () => {
  const transcript = q.renderTranscript([
    { role: "system", content: "遵守规则。" },
    { role: "user", content: "读一下 a.txt" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "文件内容" },
    { role: "assistant", content: "读完了" },
    { role: "user", content: "继续追问" },
  ]);
  assert.match(transcript, /<\|system\|>\n遵守规则。/);
  assert.match(transcript, /<\|user\|>\n读一下 a\.txt/);
  assert.match(transcript, /\[function_calls\]\n\[call:read\]\{"path":"a\.txt"\}\[\/call\]\n\[\/function_calls\]/);
  assert.match(transcript, /\[TOOL_RESULT for call_1\] \(read\)\n文件内容/);
  assert.match(transcript, /<\|assistant\|>\n读完了/);
  assert.match(transcript, /<\|user\|>\n继续追问/);
});

test("mapChatRequest：工具提示词、JSON 输出约束、max_tokens/stop、思考档位与模型选择", () => {
  const body = q.mapChatRequest({
    model: "zhipu-qingyan/glm-5.3-flash",
    messages: [
      { role: "system", content: "你是严谨的助手。" },
      { role: "user", content: "读一下 a.txt" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "文件内容" },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          description: "读取文件",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
    ],
    reasoning_effort: "max",
    response_format: { type: "json_object" },
    max_tokens: 500,
    stop: ["END"],
  });
  assert.equal(body.assistant_id, DEFAULT_ASSISTANT_ID);
  assert.equal(body.conversation_id, "");
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, "user");
  const prompt = body.messages[0].content[0].text;
  assert.match(prompt, /读一下 a\.txt/);
  assert.match(prompt, /\[function_calls\]/);
  assert.match(prompt, /\[TOOL_RESULT for call_1\]/);
  assert.match(prompt, /只输出一个合法的 JSON 对象/);
  assert.match(prompt, /约 500 个 token/);
  assert.match(prompt, /END/);
  assert.equal(body.meta_data.selected_model, "glm-5.3-flash");
  assert.equal(body.meta_data.reasoning_effort, "deep_thinking");
  assert.equal(body.meta_data.is_networking, false);

  const auto = q.mapChatRequest({ model: "chat", messages: [{ role: "user", content: "你好" }] });
  assert.equal("selected_model" in auto.meta_data, false);
  assert.equal(auto.meta_data.reasoning_effort, "thinking");
  const fast = q.mapChatRequest({ model: "glm-5.3", messages: [{ role: "user", content: "你好" }], reasoning_effort: "low" });
  assert.equal(fast.meta_data.selected_model, "glm-5.3");
  assert.equal(fast.meta_data.reasoning_effort, "");
  const off = q.mapChatRequest({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], thinking: { type: "disabled" } });
  assert.equal(off.meta_data.reasoning_effort, "");
  const high = q.mapChatRequest({ model: "glm-5.3", messages: [{ role: "user", content: "hi" }], reasoning_effort: "high" });
  assert.equal(high.meta_data.reasoning_effort, "thinking");
});

test("思考档位按模型可用的 efforts 收敛（例如只支持 high/max 的账号模型）", () => {
  const spec = { ...q.CHAT_SPEC, id: "glm-5.4", selectedModel: "glm-5.4", efforts: ["high", "max"] };
  const low = q.mapChatRequest({ model: "glm-5.4", messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" }, spec);
  assert.equal(low.meta_data.reasoning_effort, "thinking");
  const highOnly = { ...q.CHAT_SPEC, id: "glm-x", selectedModel: "glm-x", efforts: ["low", "high"] };
  const max = q.mapChatRequest({ model: "glm-x", messages: [{ role: "user", content: "hi" }], reasoning_effort: "max" }, highOnly);
  assert.equal(max.meta_data.reasoning_effort, "thinking");
});

test("deep 模型使用 deep_research 模式、关闭工具提示词、不发送 reasoning_effort", () => {
  const body = q.mapChatRequest({
    model: "deep",
    messages: [{ role: "user", content: "查一下最近的新闻" }],
    tools: [{ type: "function", function: { name: "read", parameters: {} } }],
    reasoning_effort: "max",
  });
  assert.equal(body.meta_data.chat_mode, "deep_research");
  assert.equal(body.meta_data.is_networking, true);
  assert.equal("reasoning_effort" in body.meta_data, false);
  assert.equal("selected_model" in body.meta_data, false);
  assert.doesNotMatch(body.messages[0].content[0].text, /\[function_calls\]/);
});

test("tool_choice=none 不注入工具协议；required 要求至少调用一个工具", () => {
  const tools = [{ type: "function", function: { name: "read", description: "读", parameters: { type: "object" } } }];
  const none = q.mapChatRequest({ model: "chat", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "none" });
  assert.doesNotMatch(none.messages[0].content[0].text, /工具调用协议/);
  const required = q.mapChatRequest({ model: "chat", messages: [{ role: "user", content: "hi" }], tools, tool_choice: "required" });
  assert.match(required.messages[0].content[0].text, /本轮必须调用至少一个工具/);
});

test("空消息请求被拒绝为 400 empty_messages", () => {
  assert.throws(
    () => q.mapChatRequest({ model: "chat", messages: [] }),
    (error) => error instanceof q.QingyanError && error.status === 400 && error.code === "empty_messages",
  );
});

test("nextBeijingMidnight 返回下一个北京时间 0 点", () => {
  const now = Date.parse("2026-12-22T10:00:00+08:00");
  assert.equal(q.nextBeijingMidnight(now), Date.parse("2026-12-23T00:00:00+08:00"));
  const late = Date.parse("2026-12-22T23:59:59+08:00");
  assert.equal(q.nextBeijingMidnight(late), Date.parse("2026-12-23T00:00:00+08:00"));
});
