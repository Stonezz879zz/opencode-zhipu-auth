import test from "node:test";
import assert from "node:assert/strict";
import { ZhipuPlugin, ZhipuQingyanPlugin, _internal } from "../index.mjs";
import * as opencode from "../opencode.mjs";
import * as opencode2Module from "../opencode2.mjs";
import { jsonResponse, makeZhipu, makeZhipuLoader, openaiChunk } from "./helpers.mjs";

const {
  ID,
  BASE,
  CONSOLE_BASE,
  DEFAULT_MODEL,
  MODEL_SPECS,
  mapRequestBody,
  resolveTargetURL,
  classifySignIn,
  parseWalletReport,
  parseQuotaLimit,
  usageFromZhipu,
  readZhipuUsage,
  normalizeZhipuOptions,
  keyOf,
} = _internal;

const API_KEY = "sk-zhipu-test-key-123456";

test("package 导出两个插件函数与 OpenCode 2.x 桥接入口", async () => {
  assert.equal(typeof ZhipuPlugin, "function");
  assert.equal(typeof ZhipuQingyanPlugin, "function");
  assert.deepEqual(Object.keys(opencode).sort(), ["ZhipuPlugin", "ZhipuQingyanPlugin"]);
  assert.equal(typeof opencode2Module.default, "object");
  assert.equal(typeof opencode2Module.default.id, "string");
  assert.equal(typeof opencode2Module.default.setup, "function");
  assert.equal(opencode2Module.pluginsOf(opencode).length, 2);
});

test("config 注册 zhipuai 供应商与完整模型目录，且不覆盖用户配置", async () => {
  const plugin = await makeZhipu();
  const cfg = { provider: {} };
  await plugin.config(cfg);
  const provider = cfg.provider[ID];
  assert.equal(provider.name, "智谱开放平台（API 额度）");
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(provider.api, BASE);
  assert.equal(provider.website, "https://open.bigmodel.cn/");
  assert.equal(Object.keys(provider.models).length, MODEL_SPECS.length);
  assert.equal(Object.keys(provider.models).length, 19);
  assert.deepEqual(provider.models["glm-5.4"].variants, {
    low: { reasoningEffort: "low" },
    high: { reasoningEffort: "high" },
    max: { reasoningEffort: "max" },
  });
  assert.deepEqual(provider.models["glm-5.4"].capabilities.interleaved, { field: "reasoning_content" });
  assert.equal(provider.models["glm-5.4"].structured_output, true);
  assert.equal(provider.models["glm-4.6"].structured_output, false);
  assert.deepEqual(provider.models["glm-5.2"].reasoning_options, [
    { type: "toggle" },
    { type: "effort", values: ["high", "max"] },
  ]);
  assert.equal(provider.models["glm-5.4"].modalities.input.includes("pdf"), true);
  assert.equal(provider.models["glm-4.5"].modalities.input.includes("image"), false);

  const mine = { name: "我的智谱", models: {} };
  const kept = { provider: { [ID]: mine } };
  await plugin.config(kept);
  assert.equal(kept.provider[ID], mine);
});

test("API Key 登录：去空白、拒绝空值与含空白 Key、在线校验 401 时拒绝", async () => {
  const seen = [];
  const plugin = await makeZhipu(async (url, init) => {
    seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    if (String(url).endsWith("/models")) {
      if (seen.length === 1) return jsonResponse({ ok: true });
      return jsonResponse({ error: { code: "401", message: "令牌已过期或验证不正确" } }, 401);
    }
    return jsonResponse({ ok: true });
  });
  const method = plugin.auth.methods[0];
  assert.equal(method.type, "api");
  assert.equal(method.prompts[0].type, "password");
  assert.equal(method.prompts[0].validate("  "), "API Key 不能为空");
  assert.match(method.prompts[0].validate("a b"), /空白/);

  assert.deepEqual(await method.authorize({ token: "  sk-zhipu-good-123456  " }), {
    type: "success",
    key: "sk-zhipu-good-123456",
    metadata: {},
  });
  assert.equal(seen[0].url, `${BASE}/models`);
  assert.equal(seen[0].auth, "Bearer sk-zhipu-good-123456");

  const rejected = await method.authorize({ key: "sk-bad-key" });
  assert.equal(rejected.type, "failed");
  assert.match(rejected.error, /无效|过期/);

  assert.equal((await method.authorize({ token: "   " })).type, "failed");
  assert.equal((await method.authorize({})).type, "failed");
  assert.equal((await method.authorize({ token: "sk has space" })).type, "failed");
});

test("API Key 登录：网络错误不阻塞保存有效 Key", async () => {
  const plugin = await makeZhipu(async () => {
    throw new TypeError("offline");
  });
  const result = await plugin.auth.methods[0].authorize({ token: "sk-offline-key-123" });
  assert.deepEqual(result, { type: "success", key: "sk-offline-key-123", metadata: {} });
});

test("loader 读取当前账号 Key 并暴露规范 baseURL", async () => {
  const { loader } = await makeZhipuLoader(async () => jsonResponse({ ok: true }));
  assert.equal(loader.baseURL, BASE);
  assert.equal(loader.apiKey, API_KEY);
  assert.equal(typeof loader.fetch, "function");

  const plugin = await makeZhipu();
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {});
  const fromMethods = await plugin.auth.loader(async () => ({
    type: "api",
    methods: [{ key: "sk-from-methods-123" }],
  }));
  assert.equal(fromMethods.apiKey, "sk-from-methods-123");
  assert.equal(keyOf({ type: "api", metadata: { apiKey: "sk-meta-123456" } }), "sk-meta-123456");
});

test("URL 映射把任意调用方地址固定到配置的开放平台 baseURL，并保留查询串", () => {
  assert.equal(
    resolveTargetURL("https://open.bigmodel.cn/v1/chat/completions?trace=1", BASE),
    `${BASE}/chat/completions?trace=1`,
  );
  assert.equal(resolveTargetURL("https://open.bigmodel.cn/api/paas/v4/models", BASE), `${BASE}/models`);
  assert.equal(resolveTargetURL("https://proxy.example/v1/chat/completions", BASE), `${BASE}/chat/completions`);
  assert.equal(
    resolveTargetURL("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", BASE),
    `${BASE}/chat/completions`,
  );
});

test("请求携带当前 Bearer Key、清理 SDK 凭证头并映射请求体字段", async () => {
  const seen = [];
  const { loader, setAuth } = await makeZhipuLoader(async (url, init) => {
    seen.push({ url: String(url), init });
    return jsonResponse({ id: "chatcmpl-test", choices: [] });
  });

  const body = {
    model: "glm-5.4",
    messages: [{ role: "developer", content: "be precise" }, { role: "user", content: "hi" }],
    max_completion_tokens: 123,
    tool_choice: { type: "function", function: { name: "lookup" } },
    thinking: true,
    reasoning_effort: "medium",
    stop: "END",
    response_format: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object", properties: { x: { type: "string" } } } } },
    temperature: 0.7,
    top_p: 0.9,
    stream: true,
  };

  const response = await loader.fetch("https://open.bigmodel.cn/v1/chat/completions?trace=1", {
    method: "POST",
    headers: {
      authorization: "Bearer old-key",
      "content-type": "application/json",
      "x-api-key": "old-key",
      cookie: "sid=abc",
      "x-magpie-caller-agent": "codex",
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);

  const first = seen[0];
  assert.equal(first.url, `${BASE}/chat/completions?trace=1`);
  const sent = new Headers(first.init.headers);
  assert.equal(sent.get("authorization"), `Bearer ${API_KEY}`);
  assert.equal(sent.has("x-api-key"), false);
  assert.equal(sent.has("cookie"), false);
  assert.equal(sent.has("x-magpie-caller-agent"), false);
  const payload = JSON.parse(first.init.body);
  assert.equal(payload.messages[0].role, "system");
  assert.equal(payload.max_tokens, 123);
  assert.equal("max_completion_tokens" in payload, false);
  assert.equal(payload.tool_choice, "auto");
  assert.deepEqual(payload.thinking, { type: "enabled" });
  assert.equal(payload.reasoning_effort, "high");
  assert.deepEqual(payload.stop, ["END"]);
  assert.deepEqual(payload.response_format, { type: "json_object" });
  assert.match(payload.messages[0].content, /Be precise|be precise/);
  assert.match(payload.messages[0].content, /JSON Schema/);

  setAuth({ type: "api", key: "sk-second-key-123456" });
  await loader.fetch("https://open.bigmodel.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: DEFAULT_MODEL, messages: [] }),
  });
  assert.equal(new Headers(seen[1].init.headers).get("authorization"), "Bearer sk-second-key-123456");
});

test("思考档位按模型能力映射：强制思考、可关闭模型与 GLM-5.2 特殊规则", () => {
  const forced = mapRequestBody({
    model: "glm-5.4",
    reasoning_effort: "none",
    thinking: false,
  });
  assert.equal(forced.reasoning_effort, "low");
  assert.deepEqual(forced.thinking, { type: "enabled" });
  assert.equal(mapRequestBody({ model: "glm-5.4", reasoning_effort: "xhigh" }).reasoning_effort, "max");
  assert.equal(mapRequestBody({ model: "glm-5.4", reasoning_effort: "medium" }).reasoning_effort, "high");
  assert.equal(mapRequestBody({ model: "glm-5.4", reasoning_effort: "unsupported" }).reasoning_effort, undefined);
  // 强制思考模型不能关闭 thinking
  assert.deepEqual(mapRequestBody({ model: "glm-5.3", thinking: { type: "disabled" } }).thinking, { type: "enabled" });

  const fiveOne = mapRequestBody({ model: "glm-5.1", reasoning_effort: "high" });
  assert.equal("reasoning_effort" in fiveOne, false);
  assert.deepEqual(fiveOne.thinking, { type: "enabled" });
  const off = mapRequestBody({ model: "glm-5.1", reasoning_effort: "none" });
  assert.equal("reasoning_effort" in off, false);
  assert.deepEqual(off.thinking, { type: "disabled" });

  const fiveTwo = mapRequestBody({ model: "glm-5.2", reasoning_effort: "medium" });
  assert.equal(fiveTwo.reasoning_effort, "high");
  assert.deepEqual(fiveTwo.thinking, { type: "enabled" });
  const fiveTwoNone = mapRequestBody({ model: "glm-5.2", reasoning_effort: "none" });
  assert.equal("reasoning_effort" in fiveTwoNone, false);
  assert.deepEqual(fiveTwoNone.thinking, { type: "disabled" });
  assert.equal(mapRequestBody({ model: "glm-5.2", reasoning_effort: "xhigh" }).reasoning_effort, "max");

  const old = mapRequestBody({ model: "glm-4.5", reasoning_effort: "max" });
  assert.equal("reasoning_effort" in old, false);
  assert.deepEqual(old.thinking, { type: "enabled" });
});

test("结构化输出按模型支持情况转换，并保留 JSON Schema 指令", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
  const supported = mapRequestBody({
    model: "glm-5.4",
    messages: [{ role: "system", content: "Be concise." }, { role: "user", content: "hi" }],
    response_format: { type: "json_schema", json_schema: { name: "answer", schema } },
  });
  assert.deepEqual(supported.response_format, { type: "json_object" });
  assert.match(supported.messages[0].content, /Be concise\./);
  assert.match(supported.messages[0].content, /JSON Schema/);
  assert.match(supported.messages[0].content, /"answer"/);

  const unsupported = mapRequestBody({
    model: "glm-4.6",
    messages: [{ role: "user", content: "hi" }],
    response_format: { type: "json_object" },
  });
  assert.equal("response_format" in unsupported, false);
});

test("采样参数与模型前缀规范化", () => {
  const low = mapRequestBody({ model: "zhipuai/glm-5.4", temperature: -1, top_p: -2 });
  assert.equal(low.model, "glm-5.4");
  assert.equal(low.temperature, 0.01);
  assert.equal(low.top_p, 0);
  const high = mapRequestBody({ model: "glm-5.4", temperature: 2, top_p: 2 });
  assert.equal(high.temperature, 1);
  assert.equal(high.top_p, 1);
});

test("成功的流式与 JSON 响应原样透传，不缓冲", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify(openaiChunk("你"))}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const original = new Response(stream, { headers: { "content-type": "text/event-stream" } });
  let calls = 0;
  const { loader } = await makeZhipuLoader(async () => {
    calls += 1;
    return original;
  });
  const response = await loader.fetch("https://open.bigmodel.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.4", messages: [], stream: true }),
  });
  assert.equal(response, original);
  assert.equal(calls, 1);
  assert.match(await response.text(), /data: \[DONE\]/);
});

test("401 与业务认证码标记 expired 并保留原始错误正文", async () => {
  const originalBody = { error: { code: "1001", message: "Header 中未收到 Authentication 参数" } };
  const { loader } = await makeZhipuLoader(async () =>
    jsonResponse(originalBody, 401, { "content-encoding": "gzip", "content-length": "999" }),
  );
  const response = await loader.fetch("https://open.bigmodel.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.4", messages: [] }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("x-magpie-sign-in"), "expired");
  assert.equal(response.headers.has("content-encoding"), false);
  assert.equal(response.headers.has("content-length"), false);
  assert.deepEqual(await response.json(), originalBody);
});

test("错误码分类：限流/余额/风控保持登录，参数与内容安全错误不标记", () => {
  assert.equal(classifySignIn(401, {}), "expired");
  assert.equal(classifySignIn(400, { error: { code: "1000" } }), "expired");
  assert.equal(classifySignIn(429, { error: { code: "1302", message: "rate limit" } }), "kept");
  assert.equal(classifySignIn(400, { code: 1113, msg: "余额不足" }), "kept");
  assert.equal(classifySignIn(403, { error: { code: "1220", message: "forbidden" } }), "kept");
  assert.equal(classifySignIn(429, {}), "kept");
  assert.equal(classifySignIn(400, { error: { code: "1221", message: "API 已下线" } }), "");
  assert.equal(classifySignIn(400, { error: { code: "1301", message: "内容安全" } }), "");
  assert.equal(classifySignIn(500, {}), "");
});

test("网络失败返回 502 upstream_unreachable，取消保留 AbortError", async () => {
  const { loader } = await makeZhipuLoader(async () => {
    throw new TypeError("connection refused");
  });
  const response = await loader.fetch("https://open.bigmodel.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.4", messages: [] }),
  });
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, "upstream_unreachable");
  assert.match(body.error.message, /connection refused/);

  const aborted = new AbortController();
  aborted.abort();
  const { loader: cancelLoader } = await makeZhipuLoader(async (_url, init) => {
    if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return jsonResponse({});
  });
  await assert.rejects(
    () =>
      cancelLoader.fetch("https://open.bigmodel.cn/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "glm-5.4", messages: [] }),
        signal: aborted.signal,
      }),
    (error) => error?.name === "AbortError",
  );
});

test("provider.models 暴露模型能力、上下文与思考档位", async () => {
  const plugin = await makeZhipu();
  const models = await plugin.provider.models({ api: BASE });
  assert.equal(models["glm-5.4"].api.url, BASE);
  assert.equal(models["glm-5.4"].api.id, "glm-5.4");
  assert.deepEqual(models["glm-5.4"].capabilities.interleaved, { field: "reasoning_content" });
  assert.equal(models["glm-5.4"].capabilities.toolcall, true);
  assert.equal(models["glm-4.5v"].capabilities.input.image, true);
  assert.equal(models["glm-4.5v"].structured_output, false);
  assert.deepEqual(models["glm-5.2"].reasoning_options, [
    { type: "toggle" },
    { type: "effort", values: ["high", "max"] },
  ]);
  assert.equal(models["glm-5.4"].limit.context, 1_000_000);
  assert.equal(models["glm-5.4"].cost.cache.read, 0.29879);
});

test("parseWalletReport / parseQuotaLimit 解析余额与套餐窗口", () => {
  const wallet = parseWalletReport({
    code: 200,
    success: true,
    data: {
      balance: 19.94,
      availableBalance: 18.5,
      rechargeAmount: 20,
      giveAmount: 1,
      totalSpendAmount: 2.5,
      frozenBalance: 0.5,
    },
  });
  assert.equal(wallet.balance, 18.5);
  assert.equal(wallet.rawBalance, 19.94);
  assert.equal(wallet.recharge, 20);
  assert.equal(wallet.give, 1);
  assert.equal(wallet.spend, 2.5);
  assert.equal(parseWalletReport({ data: { nothing: true } }), null);

  const quota = parseQuotaLimit({
    code: 200,
    data: {
      planName: "GLM Coding Plan",
      limits: [
        { type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 42, currentValue: 5040, usage: 12000, remaining: 6960, nextResetTime: 1758000000000 },
        { type: "CREDIT_LIMIT", unit: 6, number: 1, percentage: 13, currentValue: 7800, usage: 60000, remaining: 52200, nextResetTime: 1758400000000 },
        { type: "TIME_LIMIT", percentage: 5, currentValue: 25, usage: 500, remaining: 475, nextResetTime: 1758600000000 },
      ],
    },
  });
  assert.equal(quota.planName, "GLM Coding Plan");
  assert.equal(quota.windows.length, 3);
  assert.deepEqual(quota.windows[0].name, "5 小时额度");
  assert.equal(quota.windows[0].used, 42);
  assert.equal(quota.windows[0].amount, 5040);
  assert.equal(quota.windows[0].limit, 12000);
  assert.equal(quota.windows[0].resetsAt, 1758000000000);
  assert.equal(quota.windows[0].unit, "积分");
  assert.match(quota.windows[0].display, /42%/);
  assert.equal(quota.windows[1].name, "每周额度");
  assert.equal(quota.windows[2].name, "MCP 月度调用");
  assert.equal(quota.windows[2].aside, true);
});

test("usageFromZhipu：有套餐时余额作为只读展示，无套餐时余额参与路由", () => {
  const wallet = { balance: 12.5, recharge: 20, give: 0, spend: 7.5 };
  const quota = {
    planName: "GLM Coding Plan",
    windows: [{ name: "5 小时额度", used: 10, amount: 1000, limit: 10000, unit: "积分", display: "已用 10%" }],
  };
  const withQuota = usageFromZhipu({ wallet, quota });
  assert.equal(withQuota.plan, "GLM Coding Plan");
  assert.equal(withQuota.balance, "¥12.50");
  assert.equal(withQuota.windows[0].name, "5 小时额度");
  const balanceWindow = withQuota.windows.find((w) => w.name === "账户余额");
  assert.equal(balanceWindow.balance, 12.5);
  assert.equal(balanceWindow.aside, true);
  assert.match(balanceWindow.display, /¥12\.50/);
  assert.match(balanceWindow.display, /充值 ¥20\.00/);

  const walletOnly = usageFromZhipu({ wallet: { balance: 0 }, quota: null });
  assert.equal(walletOnly.windows.length, 1);
  assert.equal(walletOnly.windows[0].aside, undefined);
  assert.equal(walletOnly.windows[0].balance, 0);
  assert.equal(walletOnly.plan, "按量计费");
  assert.equal(usageFromZhipu({}), null);
});

test("readZhipuUsage 并行读取余额与配额，区分认证失效与临时失败", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    if (String(url).endsWith("/api/biz/account/query-customer-account-report")) {
      return jsonResponse({ code: 200, success: true, data: { balance: 33.25, rechargeAmount: 50 } });
    }
    if (String(url).endsWith("/api/monitor/usage/quota/limit")) {
      return jsonResponse({
        code: 200,
        success: true,
        data: { planName: "GLM Coding Plan", limits: [{ type: "CREDIT_LIMIT", unit: 3, percentage: 20, currentValue: 2000, usage: 10000, nextResetTime: 1_800_000_000_000 }] },
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  };
  const usage = await readZhipuUsage({ apiKey: API_KEY, baseURL: BASE, fetchImpl });
  assert.equal(usage.plan, "GLM Coding Plan");
  assert.equal(usage.signIn, "kept");
  assert.equal(usage.windows.length, 2);
  assert.deepEqual(seen.map((s) => s.url).sort(), [
    `${CONSOLE_BASE}/api/biz/account/query-customer-account-report`,
    `${CONSOLE_BASE}/api/monitor/usage/quota/limit`,
  ]);
  assert.equal(seen.every((s) => s.auth === `Bearer ${API_KEY}`), true);

  // 两个接口都返回业务码 401（HTTP 200）→ 账号失效
  const expired = await readZhipuUsage({
    apiKey: API_KEY,
    baseURL: BASE,
    fetchImpl: async () => jsonResponse({ code: 401, msg: "令牌已过期或验证不正确", success: false }),
  });
  assert.equal(expired.signIn, "expired");
  assert.match(expired.error, /无效|过期/);

  // 只有余额接口认证失败、配额接口成功 → 保留可用窗口
  const partial = await readZhipuUsage({
    apiKey: API_KEY,
    baseURL: BASE,
    fetchImpl: async (url) => {
      if (String(url).includes("/api/biz/")) return jsonResponse({ code: 401, success: false });
      return jsonResponse({ code: 200, data: { limits: [{ type: "TIME_LIMIT", percentage: 1, currentValue: 5, usage: 500 }] } });
    },
  });
  assert.equal(partial.signIn, "kept");
  assert.equal(partial.windows.length, 1);

  const broken = await readZhipuUsage({
    apiKey: API_KEY,
    baseURL: BASE,
    fetchImpl: async () => {
      throw new TypeError("connect ECONNREFUSED");
    },
  });
  assert.equal(broken.signIn, "kept");
  assert.match(broken.error, /无法读取/);
});

test("auth.usage 使用当前 Key、支持 metadata 覆盖 baseURL/consoleURL 并清理错误信息", async () => {
  const seen = [];
  const plugin = await makeZhipu(async (url) => {
    seen.push(String(url));
    return jsonResponse({ code: 200, data: { balance: 5 } });
  });
  const noAuth = await plugin.auth.usage(async () => undefined);
  assert.equal(noAuth.signIn, "expired");

  const usage = await plugin.auth.usage(async () => ({
    type: "api",
    key: API_KEY,
    metadata: { baseURL: "http://127.0.0.1:9999/api/paas/v4" },
  }));
  assert.equal(usage.signIn, "kept");
  assert.equal(usage.windows[0].name, "账户余额");
  assert.equal(seen.every((url) => url.startsWith("http://127.0.0.1:9999/api/")), true);
  assert.equal(usage.error, undefined);
});

test("normalizeZhipuOptions 校验 URL 与选项范围", () => {
  assert.throws(() => normalizeZhipuOptions({ baseURL: "ftp://example.com" }), /https/);
  assert.throws(() => normalizeZhipuOptions({ baseURL: "https://user:pass@example.com" }), /账号或密码/);
  const options = normalizeZhipuOptions({
    base_url: "https://proxy.example.com/api/paas/v4/",
    console_url: "https://console.example.com/",
    timeout_ms: 999999,
  });
  assert.equal(options.baseURL, "https://proxy.example.com/api/paas/v4");
  assert.equal(options.consoleURL, "https://console.example.com");
  assert.equal(options.timeoutMs, 120_000);
});
