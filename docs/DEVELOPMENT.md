# 智谱清言 / 智谱开放平台插件开发说明

本文记录 `packages/zhipu`（包名 `opencode-zhipu-auth`，仓库 <https://github.com/Stonezz879zz/opencode-zhipu-auth>）重做后的架构、Magpie 宿主契约、清言网页协议实测依据、请求/响应映射、错误矩阵、测试与沙箱验证方法。用户文档见 [README.md](../README.md)。

## 1. 包与入口

```text
index.mjs      测试/文档入口：ZhipuPlugin、ZhipuQingyanPlugin、_internal、_qingyan、default ZhipuPlugin
opencode.mjs   Magpie / OpenCode 1.x 入口：只导出两个插件函数
opencode2.mjs  OpenCode 2.x 桥接：{ id, setup(ctx) }，与 magpie-community/plugins 脚本保持逐字节一致
src/index.mjs  汇总导出与 _internal / _qingyan 内部工具
```

- `main: "./opencode.mjs"`，`exports["."]: "./opencode2.mjs"`。
- Magpie 宿主按函数导出发现插件：`ZhipuPlugin` 提供 `zhipuai`，`ZhipuQingyanPlugin` 提供 `zhipu-qingyan`。
- 所有子模块零第三方依赖，仅使用 Node/Bun 内置模块与 Web API（`fetch`、`Request`、`Response`、`ReadableStream`、`WebSocket`、`AbortController`、`node:crypto`、`node:child_process`、`node:fs/promises` 等）。

## 2. Magpie 宿主契约（Magpie 0.1.7042 实测）

| Hook / 字段 | 本插件实现 |
| --- | --- |
| `config(cfg)` | 用 `??=` 注册 `cfg.provider.zhipuai` 与 `cfg.provider.zhipu-qingyan`，不覆盖用户配置 |
| `auth.provider` | `"zhipuai"` / `"zhipu-qingyan"` |
| `auth.icon`、`keysUrl` | 开放平台带 `keysUrl`；网页版带 `icon` |
| `auth.maxConcurrency` | 开放平台 3；网页版 1 |
| `auth.rotating` / `auth.refreshLead` | 网页版 `true` / 600000ms（10 分钟）；开放平台无刷新 |
| `auth.options` | 网页版声明 `use_live_models`、`auto_delete_conversations` 两个布尔开关，默认 `true` |
| `auth.methods` | 开放平台：`type: "api"` API Key；网页版：浏览器登录（OAuth `opened: true` + `method: "auto"`）与粘贴 Cookie（带 `prompts` + OAuth callback） |
| `auth.refresh(auth, provider)` | 网页版返回可合并字段 `{ access, refresh, expires, accountId?, uid?, email?, metadata }`；刷新被拒抛出带 `signIn: "expired"` 的错误 |
| `auth.loader(getAuth)` | 每次请求实时调用 `getAuth()`；返回 `{ baseURL, apiKey, fetch }`；网页版在 `fetch` 内处理到期续期、401 续期重放与响应头 |
| `auth.usage(getAuth, provider, { signal }?)` | 网页版读 `user/info`；开放平台并行读余额与配额；返回 `windows`、可选 `plan/until/balance/user/error/signIn` |
| `auth.checkin(getAuth, provider)` | 网页版调用 `daily_login_score`，返回 `{ outcome, credit?, message?, until?, signIn? }` |
| `provider.models(provider, { auth, signal })` | 开放平台返回 19 个静态模型；网页版返回内置模型 + 账号 `main_chat` 实时目录（可标记 `magpie.fellBack` / `fellBackWhy` 或抛出 `signIn: "expired"`） |
| `client.auth.lock({path:{id}}, fn)` | 续期时在账号锁内重读最新凭据、刷新并保存；旧宿主不调用回调时自动回退为 `fn(undefined)` |
| `client.auth.set({path:{id}, body})` | 保存刷新后的完整 OAuth 对象，失败重试 3 次并写 `client.app.log` |
| `input.magpie.options / option` | 兼容对象、`options(providerID)` 函数、`option(providerID, key)` 函数及显式第二参数；界面开关每次 hook 调用现读 |

## 3. 模块架构

```text
                        ┌────────────────────────────────────────────┐
                        │ src/index.mjs（汇总导出）                    │
                        └───────────────┬────────────────────────────┘
              ┌─────────────────────────┴───────────────────────────┐
              ▼                                                     ▼
      src/zhipu/*（开放平台 zhipuai）                      src/qingyan/*（清言网页版 zhipu-qingyan）
  plugin.mjs   API Key 登录/校验、loader、usage、models   plugin.mjs   状态、登录方法、续期锁、usage、checkin、live models
  models.mjs   模型规格、请求体映射、思考档位/JSON/采样    chat.mjs     上游对话、loader.sendChat、错误响应、会话清理
  gateway.mjs  URL 固定、请求头清理、错误分类/标记         auth.mjs     凭证解析、刷新、user/info、模型接口、签到
  quota.mjs    余额/配额解析与并行读取                    http.mjs     信封请求、超时/取消、错误分类、脱敏
  constants.mjs 常量与 19 个模型规格                      browser.mjs  浏览器查找/启动/CDP Cookie 捕获/轮询/清理
                                                          sign.mjs     校验位时间戳、md5 签名、设备号、请求头
                                                          cookies.mjs  Cookie Jar、Cookie 域过滤
                                                          models.mjs   内置模型、v2/v1 实时目录解析合并
                                                          prompt.mjs   转写、工具提示词、请求映射
                                                          stream.mjs   SSE 解析、工具信封、OpenAI 转换
                                                          constants.mjs 端点、常量、内置模型
                        └────────────────────────────────────────────┘
                                   src/common.mjs（共享工具）
```

- 无模块级账号状态：账号只通过 `getAuth()` 读取；`createPlugin` 闭包只保存按账号隔离的内存 Cookie Jar、在途续期 Promise、最近续期映射和活动浏览器登录句柄。
- 测试注入：`fetchImpl`、`browserLauncher`、`browserLauncherOptions`、`browserLaunchTimeoutMs` 仅用于测试，不是用户配置项。
- 凭证隔离：清言 OAuth 令牌只发给配置的 `baseURL`，且 URL 固定；开放平台请求只使用 `Authorization: Bearer <API Key>`，不发送 Cookie。

## 4. 清言网页协议（2026-12-22 实测）

### 4.1 端点

| 用途 | 方法与路径 | 认证 |
| --- | --- | --- |
| 刷新令牌 | `POST /chatglm/user-api/user/refresh`，body `{}` | `Authorization: Bearer <refresh_token>` |
| 账号信息 | `GET /chatglm/user-api/user/info` | `Authorization: Bearer <access_token>` |
| 实时模型目录 v2 | `GET /chatglm/agent-api/operation/detail?tag=available_models_v2` | Bearer access |
| 实时模型目录 v1（回退） | `GET /chatglm/agent-api/operation/detail?tag=available_models` | Bearer access |
| 普通对话 SSE（main_chat legacy） | `POST /chatglm/backend-api/assistant/stream` | Bearer access |
| Agent 任务 / AgentMore SSE（chat_agent） | `POST /chatglm/agent-api/chat/stream` | Bearer access |
| Agent 引擎 SSE（engine_agent） | `POST /chatglm/mainchat-api/engine/stream` | Bearer access |
| 删除普通临时会话 | `POST /chatglm/mainchat-api/conversation/bulk_delete`，body `{conversation_ids:[id], assistant_id}` | Bearer access |
| 删除 Agent 临时会话 | `DELETE /chatglm/agent-api/conversation/delete`，body `{conversation_ids:[id]}` | Bearer access |
| 每日签到 | `POST /chatglm/member-api/member/daily_login_score`（无 body） | Bearer access |

### 4.2 签名与设备号

从 `https://chatglm.cn/assets/index-*.js` 与 `https://original.chatglm.cn/main.*.js` 当前脚本提取并实测确认：

```js
timestamp = String(Date.now());
// 把倒数第二位替换为：(各位数字之和 - 倒数第二位) % 10
nonce = randomUUID().replaceAll("-", "");     // 32 位小写 hex
sign = md5(`${timestamp}-${nonce}-8a1317a7468aa3ad86e997d08f3f31cb`);
```

- `X-Device-Id` 必须为 32 位 hex 或标准 UUID。实测：缺失 → HTTP 400 `{"status":40001}`；`abc`、`devtest`、16 位 hex、非 hex 32 字符 → HTTP 400 `{"status":40004}`；32 位 hex（大小写）与标准 UUID → 通过。
- 当前网页客户端请求头（`Cu()` / `Ete()`）包括：`Content-Type: application/json;charset=UTF-8`、`App-Name: chatglm`、`X-Device-Id`、`X-Request-Id`、`X-App-Platform: pc`、`X-App-Version: 0.0.1`、`X-Timestamp`、`X-Nonce`、`X-Sign`、`Authorization`。插件同时发送 `Origin`、`Referer`、`Accept-Language` 与浏览器 UA。
- 旧版 `original.chatglm.cn` 与当前 `chatglm.cn` 的登录、用户、模型与对话接口共用同一后端令牌；插件默认使用 `https://chatglm.cn`。

### 4.3 访客账号与令牌特征

- 未登录打开网页会先调用 `POST /chatglm/user-api/guest/access`，服务端下发访客 `chatglm_refresh_token`（JWT payload 含 `is_guest: true`、`uid`、`device_id`、`exp`）。
- 插件通过解码 JWT 的 `is_guest` 声明在浏览器轮询与粘贴登录中跳过访客令牌；刷新响应里出现 `is_guest: true` 也会被拒绝。
- JWT payload 还提供 `uid`、`device_id`、`exp`，用于账号标识、设备号与过期时间；缺失时回退到元数据或生成合法设备号。

### 4.4 刷新与错误码

| 场景 | 服务端响应 | 插件处理 |
| --- | --- | --- |
| 刷新成功 | HTTP 200 `{status:0,result:{access_token,refresh_token,user_id,is_guest}}` | 轮换刷新令牌，保存并返回 `{access,refresh,expires,accountId?,uid?,metadata}` |
| 刷新令牌过期/已轮换/格式错误/缺失 | HTTP 400 `{status:40012,message:"bad request(40012)"}` | 刷新场景 → 认证失败 `kind: "auth", signIn: "expired"`（旧版误判为限流） |
| 刷新令牌签名无效 | HTTP 401 `{status:40102}` | 同上，`sign_in_rejected` + `expired` |
| 访问令牌无效/过期 | HTTP 401 `{status:40102}` 或 HTTP 200 `{status:40103}` | 普通请求：裸 401（`signIn: ""`）→ loader 续期重放；无刷新令牌/重放仍 401 → `expired` |
| 普通接口风控/限流 | HTTP 400/429 `{status:40012}` | `kind: "rate_limit", status: 429, signIn: "kept"` |
| HTTP 403 非认证 | 任意 | `kind: "upstream", status: 502, code: "upstream_forbidden"`，不标记账号 |
| 签名/设备号校验失败 | HTTP 400 `{status:40001|40004}` | `kind: "invalid", status: 400`，消息提示签名或设备标识未通过 |
| 返回 HTML/WAF 验证页 | `text/html` | `kind: "protocol", status: 502, code: "waf_challenge"` |
| 非 SSE 成功 JSON | `application/json` 且 `status: 0` | `kind: "protocol", status: 502, code: "invalid_content_type"` |

### 4.5 模型目录

`available_models_v2` 返回 4 个场景：`agent_model`、`agentmore`、`coding_plan`、`main_chat`。

- 当前新版前端（`chatglm_index.js`）的场景选择逻辑：
  - 普通对话（`chat` / `main_chat`，非 Agent）→ `main_chat`，effort 取值 `""` / `thinking` / `deep_thinking`
  - 任务 / Agent（`chat_agent`）无项目 → `agent_model`；带项目或 AgentMore/GeneralChat 部分页面 → `agentmore`，effort 取值 `low` / `high` / `max`
  - 订阅 Coding Plan → `coding_plan`（插件不暴露为积分模型）
- 插件解析：`main_chat` → 原有 `chat` / `glm-5.3-flash` / `glm-5.3` / `deep`（同 id 更新 efforts/描述）；`agent_model` → `agent-<model>`（`mode: "chat_agent"`）；`agentmore` → `agentmore-<model>`（`chat_agent`）与 `engine-<model>`（`mode: "engine_agent"`）；同时保存各场景 `default` 用于修正自动模型（`agent` / `agentmore` / `engine`）。
- 访客实测：`main_chat` / `agent_model` / `agentmore` 都是 GLM-5.3（`glm-5.3`）与 GLM-5.3-Flash（`glm-5.3-flash`），`coding_plan` 额外包含 GLM-5.4 等。真实非会员账号实测：`main_chat` / `agent_model` / `agentmore` 额外包含 GLM-5.4，插件合并后本机 Magpie 显示 17 个模型（含 `glm-5.4`、`agent-glm-5.4`、`agentmore-glm-5.4`、`engine-glm-5.4`）。
- `main_chat` 请求省略 `meta_data.selected_model` 时服务端按账号等级选择默认模型（访客实测 200 正常回复），因此内置 `chat` 模型不发送 `selected_model`；Agent 自动模型使用实时场景默认值或静态回退 `glm-5.3-flash`。

### 4.6 对话 SSE 帧语义（实测长回复）

```text
#1  {status:"init", conversation_id, parts:[]}
#2  {status:"init", parts:[{logic_id, status:"init", content:[{type:"text", text:"小"}]}]}
#3  {status:"init", parts:[{logic_id, status:"init", content:[{type:"text", text:"猫"}]}]}
...
#N  {status:"init", parts:[{logic_id, status:"finish", content:[{type:"text", text:"<全文快照>"}]}]}
#N+1{status:"finish", parts:[{logic_id, status:"finish", content:[{type:"text", text:"<全文快照>"}]}]}
```

- `status: "init"` 的 part 内容是**增量**，需要追加；`status: "finish"` 的 part 内容是**全文快照**，需要覆盖。
- 顶层 `status: "finish"` 才表示流正常结束；`conversation_id` 在首帧与结束帧中均出现，用于结束后调用 `bulk_delete`（实测 HTTP 200 `status: 0`）。
- 思考内容以 `type: "think"` 的 content item 出现，进入 `reasoning_content`；正文 `text` / `code` / `execution_output` 进入 `content`。

### 4.6.1 Agent 通用流（chat_agent / engine_agent）

来自 `chatglm_index.js` 及分包 `ChatList-B-7-PF3O.js` / `index-Z-hXkn-g.js`：

- 请求端点：
  - `chat_agent`（界面“任务”）→ `/chatglm/agent-api/chat/stream`
  - `engine_agent`（界面“Agent”）→ `/chatglm/mainchat-api/engine/stream`
  - 旧普通对话 / deep → `/chatglm/backend-api/assistant/stream`
- 请求体（general stream）：

```json
{
  "assistant_id": "65940acff94777010aa6b796",
  "conversation_id": "",
  "chat_type": "user_chat",
  "meta_data": {
    "cogview": { "rm_label_watermark": false },
    "is_test": false,
    "input_question_type": "xxxx",
    "channel": "",
    "chat_mode": "chat_agent | engine_agent",
    "reasoning_effort": "low | high | max",
    "selected_model": "glm-5.3",
    "is_networking": true,
    "platform": "pc",
    "mcp_list": []
  },
  "messages": [{ "role": "user", "content": [{ "type": "text", "text": "..." }] }]
}
```

- 桌面端本地任务在前端会使用 `chat_mode: "work_agent"` 并在请求中附带 `device_id`、`work_permission`、`pending_tool_results`（依赖 Electron `window.electronAPI.work` 与本机绑定设备）；插件不实现该本地模式，只支持云端 `chat_agent` / `engine_agent`。
- 响应帧：
  - 顶层 `status`: `init` / `finish` / `error` / `intervene` / `waiting`；`last_error.error_code` 为业务错误码（如 `-1001` 积分不足、`10024` 会话终止、`-1009` 任务超限、`-1010`/`10040` 会员/积分限制、`10062` 排队、`10063` 模型访问受限）。
  - 顶层 `meta_data.if_increase_push`（布尔）：`true` 表示 part 内容为增量追加，`false` 表示全量为快照覆盖；缺失时回退到 part `status === "finish"` 覆盖。
  - `parts[].content[]` 类型：`text` / `code` / `execution_output`（正文）、`think`（思考）、`tool_calls`（清言云端内置工具调用，结构 `{ id?, name, arguments }`）、`tool_result`（工具结果，`content` 可能为数组）、`image`（`image: [{ image_url }]`）、`file` / `report`、`dir` / `widget` / `todo_list`。
  - `part.meta_data.show_type === "mc_tool_result" | "mc_tool_result2"` 的 `text` 是云端工具结果展示文本，不是最终回答。
- 插件映射：`tool_calls` / `tool_result` 与 `mc_tool_result*` 文本忽略；`think` → `reasoning_content`；`text` → 正文；`image` / `file` / `report` → 追加 Markdown 图片或文件链接；`status: "intervene"` → 400 `content_intervened`；`-1001` / `10040` → 402 `insufficient_credits` + `signIn: "kept"`；`10062` / `-1009` → 429 kept；`10063` / `-1010` → 403 kept。
- 线上访客实测（2026-12-22）：`POST /chatglm/agent-api/chat/stream` body `chat_mode: "chat_agent"` 返回 HTTP 200 `{"status":-1001,"message":"剩余积分不足，可购买积分充值包获得更多积分"}`；`POST /chatglm/mainchat-api/engine/stream` body `chat_mode: "engine_agent"` 返回 HTTP 200 `{"status":-1001,"message":"抱歉，您的积分不足"}`。两接口均被服务端识别并进入积分校验，插件分别映射为 HTTP 402 `insufficient_credits` + `x-magpie-sign-in: kept`。
- 真实非会员账号实测（2026-12-22，200 积分）：`agent-glm-5.3-flash`（`chat_agent`、`reasoning_effort: "low"`）非流式请求 1.3s 返回 `{"content":"好的","finish_reason":"stop"}`；`engine-glm-5.3-flash`（`engine_agent`）流式请求返回 OpenAI SSE `content: "好"`、`finish_reason: "stop"`、`usage` 与 `[DONE]`；两次合计消耗 3.4 积分（200 → 196.6）。

### 4.7 额度与签到字段

- 当前网页端 `member_info.left_score` 直接以积分显示（新前端 `parseFloat(left_score)`；每日签到 `score` 直接加到 `left_score` 上），旧版 `/100` 是错误换算。
- 新前端还读取 `member_info.token_left_percent`（别名 `token_left_percent`）显示 Token 使用比例；`member_status === 2` 表示会员生效，`level` 为 `vip` / `svip`；`member_expiration_time` 为秒级时间戳。
- 每日签到接口与旧/新前端一致：`POST /chatglm/member-api/member/daily_login_score`，成功返回 `{status: 0, result: {score: <number>}}`。

## 5. 浏览器登录实现

1. 仅在显式调用浏览器登录方法时启动；`config`、`loader`、`usage`、`provider.models` 不会弹浏览器。
2. 同一插件实例只保留一个 `activeBrowserLogin`；新登录先 `cancel()` 旧会话（中止轮询、关闭窗口、删除 profile）。
3. 查找浏览器顺序：`browser_path` / `ZHIPU_BROWSER_PATH` / `ZHIPU_BROWSER` → Windows 默认浏览器注册表（仅接受 chrome/msedge/chromium/brave）→ 常见安装路径。
4. 启动参数：`--user-data-dir=<临时目录>`、`--remote-debugging-port=0`、`--remote-debugging-address=127.0.0.1`、`--no-first-run`、`--no-default-browser-check`、`--disable-sync`、`--disable-default-apps`、`--disable-features=Translate,MediaRouter,OptimizationHints`、`--window-size=1280,900`、`--new-window`，Edge 追加 `--edge-skip-compat-layer-relaunch`。
5. 清理环境变量：`__COMPAT_LAYER`、`COMPAT_LAYER`、`CHROME_HEADLESS`、`ELECTRON_RUN_AS_NODE`、`CHROME_CRASHPAD_PIPE_NAME`（本机实测 `__COMPAT_LAYER` 会导致 Chromium 启动即退出）。
6. 通过 profile 目录下 `DevToolsActivePort` 获取端口，校验 `/json/version` 返回的 `webSocketDebuggerUrl` 必须是 `ws:` + 回环主机；使用 `Storage.getCookies` 读取浏览器级 Cookie（含 HttpOnly）。
7. `harvestBrowserCookies` 轮询：过滤适用域 Cookie → 找 `chatglm_refresh_token` → 访客 JWT 跳过（不发起网络请求）→ 非访客令牌触发 `validate`（刷新 + user/info）→ 成功返回 `{result, jar}`；同一令牌校验失败每 5 秒重试；超时错误附带最近状态（例如仍是访客账号）；窗口关闭/取消立即结束。
8. 成功结果中的非业务 Cookie（如 `acw_tc`）随登录结果写入该账号的内存 Cookie Jar，后续请求继续携带；浏览器关闭后临时 profile 目录重试删除。

## 6. 网关与续期流程

### 6.1 清言网页版 `loader.fetch`

```text
getAuth() → 无登录态返回 401 sign_in_required/expired
active = latestAuth(stored)（吸收内存中刚续期但宿主尚未回写的新令牌）
若存在 refresh 且到期窗口内（10 分钟）→ refreshForRequest()
  └─ client.auth.lock 内重读已保存凭据；若其他请求/宿主已续期则直接采用；否则 spendRenewal()
     └─ refreshCredential → makeAuth → 记入 renewed 映射与 Cookie Jar → client.auth.set 保存
sendChat():
  GET /models → 内置模型列表
  POST .../chat/completions → 按模型 mode 选择上游：assistant → /backend-api/assistant/stream；chat_agent → /agent-api/chat/stream；engine_agent → /mainchat-api/engine/stream
  然后转换为 OpenAI SSE / JSON
若响应 401：
  本次请求已主动续期过 → 直接标记 expired
  否则有 refresh → refreshForRequest() 后重放一次；重放 401 → expired；成功 → renewed
无 refresh → 401 expired
响应 ok 且本次续期过 → x-magpie-sign-in: renewed
```

- 并发请求共享 `renewalInFlight` 中同一刷新令牌的 Promise，避免一次性刷新令牌被二次消费。
- 会话清理：普通模型调用 `POST /chatglm/mainchat-api/conversation/bulk_delete`；Agent 模型优先 `DELETE /chatglm/agent-api/conversation/delete`（body `{conversation_ids:[id]}`），失败回退 `bulk_delete`。
- 旧宿主 `auth.lock` 是空实现（不调用回调）时，`inAccountLock` 检测到 `ran === false` 后直接执行 `fn(undefined)` 并用 `getAuth()` 读取当前凭据。
- 宿主重启后内存中的 `renewed` / Cookie Jar / 在途锁丢失，但 `auth.refresh` 的轮换结果已由宿主写入 `plugin-auth.json`。

### 6.2 工具调用映射

- 请求侧：`tools` 规范化后写入提示词（最多 20,000 字符），示例选择必填的字符串参数；`tool_choice: "none"` 不注入，`required` 追加必须调用规则，指定函数名时只保留该工具。
- 响应侧：
  - 非流式：`splitToolEnvelope` 在完整文本中找 `[function_calls]` / `<<<TOOL_CALLS>>>`，解析 `[call:name]{json}[/call]` 或 JSON 数组，坏 JSON 尝试转义修复/补全右花括号/抢救最后一个未闭合调用；正文与 `tool_calls` 分离。
  - 流式：`openAIStream` 用 12 字符窗口缓存正文以识别跨帧开头标记；进入工具模式后缓存到结束再一次性输出 `tool_calls` delta（index 递增、带 `id`、`type: "function"`、`function.name/arguments`），`finish_reason: "tool_calls"`。
- 历史回灌：assistant 的 `tool_calls` 渲染为工具信封，tool 消息渲染为 `[TOOL_RESULT for id] (name)`。
- Agent 帧解析：`renderPart` 跳过 `tool_calls` / `tool_result` 内容项和 `show_type=mc_tool_result*` 文本，渲染 `image` 与 `file` / `report` 为 Markdown 链接；`streamChatEvents` 按 `meta_data.if_increase_push` 判断追加或覆盖。

## 7. 开放平台（zhipuai）设计

- 模型目录为静态 19 个模型（按官方文档整理：上下文、输出、模态、价格、发布日期、思考档位、结构化输出支持）。
- 思考档位实现：
  - `forcedThinking`：强制 `thinking.type = enabled`；`reasoning_effort` 只保留 `low`/`high`/`max`，`none/minimal/off/disabled` → `low`，`medium` → `high`，`xhigh` → `max`，其他删除。
  - `toggle + efforts`（`glm-5.2`）：关闭类输入 → 删除 effort + `thinking.disabled`；`low/medium` → `high`，`xhigh` → `max`，`high/max` → 对应值 + `thinking.enabled`。
  - 仅 `toggle`（无 efforts）：只设置 `thinking.enabled/disabled`，不发送 `reasoning_effort`。
- 额度：
  - `GET {consoleBase}/api/biz/account/query-customer-account-report`（Bearer API Key）→ `data.balance / availableBalance / rechargeAmount / giveAmount / totalSpendAmount`。
  - `GET {consoleBase}/api/monitor/usage/quota/limit`（Bearer API Key）→ `data.planName`、`data.limits[]`（`CREDIT_LIMIT` / `TOKENS_LIMIT` / `TIME_LIMIT`）。
  - 两个接口都认证失败（HTTP 401 或 HTTP 200 业务 `code: 401`）才判定账号失效；一个成功一个失败保留可用窗口；都失败返回 `signIn: "kept"` 说明。
  - 当存在套餐窗口时，余额窗口设置为 `aside: true`，避免 Coding Plan 账号余额 0 被路由认为耗尽。
- 兼容的余额旧接口字段（`giftBalance` / `voucherBalance` / `usedTokens`）未做展示，保持解析容错即可。

## 8. 测试矩阵

| 文件 | 项数 | 覆盖 |
| --- | --- | --- |
| `test/zhipu.test.mjs` | 20 | 导出、opencode2、config、API Key 登录（trim/空/空白/401/网络）、loader、URL 映射、头清理、请求体映射、思考档位、结构化输出、采样、流式透传、401/错误码、网络/取消、模型能力、余额/配额解析、usage（成功/认证/部分/网络）、选项校验 |
| `test/qingyan-core.test.mjs` | 20 | config、签名向量/校验位、设备号、请求头、Cookie Jar/域过滤、凭证解析、刷新轮换/访客/拒绝分类、积分/会员/Token 映射、v2/v1 解析、合并、转写、请求映射、思考档位收敛、deep、空消息、北京时间重置点 |
| `test/qingyan-agent.test.mjs` | 11 | 内置 Agent 模型（任务/AgentMore/引擎）、Agent 请求体与 low/high/max、v2 三场景解析与默认模型修正、loader 选择 `agent-api/chat/stream` 与 `mainchat-api/engine/stream`、Agent 帧（think/text/image/file、忽略云端 tool_calls/tool_result 与 mc_tool_result*）、`if_increase_push` 全量快照、402/429/403 错误码、intervene 400、Agent 删除与 bulk_delete 回退、provider.models 合并 Agent 目录 |
| `test/qingyan-gateway.test.mjs` | 13 | SSE 增量/快照/多段落/截断/空流/错误帧、回显剥离、工具信封解析/修复/抢救、非流式/流式/工具/usage/会话清理、自动删除开关、上游错误、WAF/非 SSE、端点限制、200 认证信封、取消 |
| `test/qingyan-auth.test.mjs` | 17 | 粘贴登录、缺失/访客、`auth.refresh`、401 续期重放 + WAF jar、主动续期、重放 401/刷新被拒/无刷新、旧宿主回退、usage（成功/续期/过期/访客/网络/未登录）、models（实时/回退/过期/关闭/续期）、签到（领取/已签/访客/过期/未登录）、浏览器登录（访客跳过/关闭/取消/失败/替换旧会话）、harvest 超时、选项声明 |
| `test/integration.test.mjs` | 2 | 本地 HTTP 模拟清言全链路（含 Agent 端点与 DELETE 会话清理）；本地 HTTP 模拟开放平台全链路 |

`npm test` 结果：83 tests / 83 pass / 0 fail（Node v26.13.1，耗时约 0.7s）。

## 9. 隔离 Magpie 沙箱验证记录（Magpie 0.1.7042，2026-12-22）

环境：

- 独立临时目录作为 `HOME` / `USERPROFILE` / `APPDATA` / `LOCALAPPDATA` / `XDG_CONFIG_HOME` / `XDG_CACHE_HOME` / `XDG_DATA_HOME`，使用真实 `magpie` 可执行文件与真实 Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`）。
- Bun 运行时从本机缓存复制（1.4.5 / 1.5.0）；插件目录直接加载 `D:\Agent\插件\packages\zhipu`。
- 本地 Node HTTP 模拟服务监听 `127.0.0.1:38471`：
  - `GET /` 返回登录页：150ms 后写入访客 `chatglm_refresh_token`，900ms 后写入真实 `chatglm_refresh_token` 与 `acw_tc=waf-login`。
  - 校验每个 API 请求的 `X-Timestamp`（13 位）、`X-Nonce`（32 hex）与 `X-Sign = md5(ts-nonce-secret)`。
  - 实现 `/chatglm/user-api/user/refresh`（按 `X-Device-Id` 签发新 JWT）、`user/info`（`left_score: "256.50"`、`token_left_percent: "80%"`、VIP）、`operation/detail?tag=available_models_v2`、`assistant/stream`（分帧 SSE）、`conversation/bulk_delete`、`member/daily_login_score`。
- 插件选项：`magpie plugin options zhipu '{"base_url":"http://127.0.0.1:38471","browser_path":"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe","browser_poll_ms":500,"browser_login_timeout_ms":60000}'`。

验证结果：

1. `magpie plugin add D:\Agent\插件\packages\zhipu` → `✓ added`；`magpie plugin list --json` 的 `provides` 为 `["zhipuai","zhipu-qingyan"]`；`plugin list` 显示 `zhipuai (19 models)`、`zhipu-qingyan (4 models)`。
2. `printf '1\n' | magpie plugin login zhipu-qingyan`（浏览器登录）：
   - 输出登录方式列表 → 打印浏览器 instructions → 约 1 秒后 `✓ signed in to 智谱清言（网页版 · 积分）`；
   - 模拟服务端日志确认：`GET /`（浏览器）→ `POST /user/refresh`（带签名头、Cookie 含浏览器写入的 `chatglm_refresh_token`）→ `GET /user/info`；访客 Cookie 阶段未发起刷新请求；
   - 窗口与 `%TEMP%\magpie-zhipu-login-*` 目录已清理；`plugin-auth.json` 中保存 `type: "oauth"`、`access`、`refresh`、`expires`、`accountId: "沙箱用户"`、`uid: "u-sandbox-1"`、`metadata.source: "qingyan-web"`、`metadata.deviceId: 0123...`、`metadata.plan: "VIP"`。
3. `magpie plugin list` → `zhipu-qingyan ... signed in as 沙箱用户`。
4. `magpie quota zhipu-qingyan --json` → `name: "积分余额"`、`balance: 256.5`、`display: "256.5 积分"`、`Token 额度 used: 20 / remaining: 80 / aside: true`、`plan: "VIP"`、`user: "沙箱用户"`。
5. `magpie provider zhipu-qingyan` → 4 个模型（`chat` / `glm-5.3-flash` / `glm-5.3` / `deep`），`account 沙箱用户 VIP`。
6. `magpie provider test zhipu-qingyan chat` → `✓ chat`；模拟服务端日志确认 `POST /chatglm/backend-api/assistant/stream` 与 `POST /chatglm/mainchat-api/conversation/bulk_delete` 均以签名请求完成。
7. `magpie plugin logout zhipu-qingyan` 后 `printf '2\npasted-refresh-token-...\n' | magpie plugin login zhipu-qingyan`（粘贴登录）→ `✓ signed in`，再次验证成功。

真实线上接口验证（非沙箱，访客账号 + 本机已登录真实账号）：

- `GET https://chatglm.cn/` 与 `/assets/index-DSgZEK-7.js` 可访问；从新/旧前端脚本确认签名算法与密钥。
- 通过 `POST /chatglm/user-api/guest/access` 获取访客 JWT；验证设备号规则（32 hex/UUID 通过、缺失 40001、非法 40004）。
- 用新插件对 `https://chatglm.cn` 实测：
  - `provider.models` → 返回内置 4 模型（实时目录来自线上 `available_models_v2`，无 `fellBack`）；
  - 非流式 `chat`（不发送 `selected_model`）→ HTTP 200 `chat.completion`，正文「你好」；
  - 流式 `glm-5.3-flash` → HTTP 200 SSE，正文分块 + `finish_reason: "stop"` + `[DONE]`；
  - 两次均触发 `conversation/bulk_delete`（线上返回 `status: 0`）；
  - `auth.usage` / `checkin` 对访客账号分别返回 `signIn: "expired"` 与 `outcome: "ineligible"`；
  - 伪造刷新令牌请求线上 `/user/refresh` → 服务端返回 HTTP 401 `40102`，插件映射为 `sign_in_rejected` + `signIn: "expired"`（证明新签名/头被服务端接受，不是 40001/40004）。
  - Agent 模型线上探测（访客账号）：`agent-glm-5.3` → `/chatglm/agent-api/chat/stream`，`engine-glm-5.3` → `/chatglm/mainchat-api/engine/stream`，均返回 HTTP 200 `status: -1001`（剩余积分不足 / 抱歉，您的积分不足），插件返回 HTTP 402 `insufficient_credits` + `x-magpie-sign-in: kept`。
  - Agent 模型真实账号验证（本机已登录的非会员账号）：`agent-glm-5.3-flash` 非流式返回 `好的`；`engine-glm-5.3-flash` 流式返回 `好` 与 `[DONE]`；两次消耗 3.4 积分；线上 `provider.models` 返回 17 个模型（内置 13 个 + 实时目录的 `glm-5.4`、`agent-glm-5.4`、`agentmore-glm-5.4`、`engine-glm-5.4`）且无 `fellBack`。复杂多步任务与云端工具结果展示未用真实账号逐项验证，由 `test/qingyan-agent.test.mjs` 与 `test/integration.test.mjs` 的模拟 SSE 覆盖。

## 10. 已知风险与后续维护点

- 签名算法/密钥：若清言前端脚本变化，优先检查 `chatglm_index.js` 中 `X-Timestamp` / `X-Sign` 生成处，并更新 `src/qingyan/sign.mjs` 与固定向量测试。
- 接口路径：`src/qingyan/constants.mjs` 的 `ENDPOINTS` 集中管理；`available_models_v2` 的场景名/字段、`user/info` 的 `member_info` 字段、签到响应 `score` 字段均需按线上返回调整 `models.mjs` / `auth.mjs`。
- 真实账号：浏览器登录与粘贴登录在真实清言账号上的积分刷新、每日签到、会员等级展示依赖线上字段；若字段缺失，插件退化为不显示对应窗口，不影响对话。
- Agent 模式：`chat_agent` / `engine_agent` 端点在线存在且需要真实账号积分（访客返回 `-1001`）；简单文本任务的非流式/流式成功路径已用真实账号验证，但复杂多步任务、云端内置工具调用/结果、图片/文件产物与 `intervene` 等分支仍依赖前端源码与模拟帧测试；线上若新增内容类型、状态或场景字段，需同步更新 `src/qingyan/stream.mjs`、`models.mjs`、`prompt.mjs`。桌面端本地 `work_agent`（设备绑定/权限/Electron 桥）不在纯网页协议范围内。
- 开放平台余额/配额接口为控制台内部接口，字段可能变化；解析失败会返回 `signIn: "kept"` 的可读错误，不影响模型推理。
- 多账号：每个账号独立 Cookie Jar，按 uid / accountId / deviceId / refresh / access 依次作为键；`rotating: true` 让 Magpie 不把一次性刷新令牌同步到其他电脑。

## 11. 发布到 Magpie 插件市场

Magpie 的插件分发分为官方注册表与第三方插件：

- **官方 `registry.json`**：只收录 `magpie-community/plugins` 仓库 `packages/` 下由维护者自己维护的包，不接受外部新包；`@magpie-community/*` scope 也只能由维护者发布。
- **第三方（Unofficial）**：本插件使用独立包名 `opencode-zhipu-auth`，通过 **公开 GitHub 仓库 + `magpie-plugin` topic** 与 **npm 发布**上架；Magpie 的 Plugins 页面会从 GitHub topic 与 npm 搜索索引展示（标注未由 Magpie 审核）。

发布清单与已执行步骤（2026-12-22）：

- [x] `npm run check` 通过：83 项测试全部通过。
- [x] `opencode2.mjs` 与 `packages/dtmaas/opencode2.mjs`（magpie-community/plugins `scripts/opencode2.mjs`）字节一致；`main` 只导出函数；`index.mjs` 的 helper 均在 `_internal` / `_qingyan`。
- [x] `package.json`：`name: "opencode-zhipu-auth"`、`version: "0.2.0"`、`license: "MIT"`、`author: "Stonezz879zz"`、`publishConfig.registry: "https://registry.npmjs.org/"`、`publishConfig.access: "public"`、`repository/homepage/bugs` 指向 <https://github.com/Stonezz879zz/opencode-zhipu-auth>；内联 SVG base64 `magpie.icon`（814 字节）；`magpie.summary` zh 229 字节 / en 174 字节（≤300）；`npm pack` 共 25 个文件、93.1 KB（含 `opencode2.mjs`、`src/`、`docs/`、`README.md`、`LICENSE`，不含 `test/`）。
- [x] README 明确：npm / GitHub / 本地目录三种安装命令、第三方非官方声明、双供应商登录方式、Agent 模型与限制、权限与额度、测试与验证。
- [x] 在插件根目录初始化 Git 仓库（分支 `main`），提交 `caa05ca Initial release: Zhipu Qingyan and Zhipu Open Platform provider plugin for Magpie and OpenCode`。
- [x] 使用 `gh repo create Stonezz879zz/opencode-zhipu-auth --public --source . --remote origin --push` 创建并推送公开仓库 <https://github.com/Stonezz879zz/opencode-zhipu-auth>。
- [x] 添加 GitHub topics：`magpie-plugin`、`opencode`、`opencode-plugin`、`magpie`、`zhipu`、`chatglm`。
- [x] 使用 npm 官方账号与 Granular Token（stage-only）执行 `npm stage publish --registry=https://registry.npmjs.org/ --access public`，上传 `opencode-zhipu-auth@0.2.0`，stage id `c3d7c238-b4fd-49e1-8f57-443ce14d3e47`（shasum `b06daec26312d3846971042b8be9410fb6afe0b8`，tag `latest`，public，状态 `validating`）。
  - 在 npmjs.com Staged Packages 完成 2FA 批准前，registry 仅显示占位版本 `0.0.0-stage`；批准后 `dist-tags.latest` 才会变为 `0.2.0`。
- [x] 2FA 批准后核验（2026-12-22）：`npm stage list` 已无待审包；`npm view opencode-zhipu-auth version dist-tags --registry=https://registry.npmjs.org/` 返回 `0.2.0` / `latest: 0.2.0`，`repository.url` 指向本仓库；<https://usemagpie.ai/p/opencode-zhipu-auth> 与 <https://usemagpie.ai/p/github/Stonezz879zz/opencode-zhipu-auth> 均返回 HTTP 200（标题 `opencode-zhipu-auth · magpie plugin`）。
- [x] 全新隔离 Magpie 沙箱安装核验：`magpie plugin add opencode-zhipu-auth` 输出 `✓ added opencode-zhipu-auth@latest`，`plugin list --json` 的 `loaded[].provides` 为 `["zhipuai", "zhipu-qingyan"]`，`magpie plugin login zhipu-qingyan` 显示两个登录方式；另一个全新沙箱 `magpie plugin add github:Stonezz879zz/opencode-zhipu-auth` 输出 `✓ added github:Stonezz879zz/opencode-zhipu-auth` 并识别 `opencode-zhipu-auth 0.2.0`，同样识别两个供应商与两个登录方式。
- [ ] 每次发布新版本：更新 `version` → `npm run check` → 提交并推送 GitHub → `npm stage publish --registry=https://registry.npmjs.org/ --access public` → 在 npmjs.com 批准 2FA；GitHub topic 保持 `magpie-plugin`。

发布说明需注明：`zhipu-qingyan` 使用清言消费端网页版非公开接口，协议与风控可能变化；Agent 模型需要真实账号网页版积分；浏览器登录依赖本机 Chromium 系浏览器与运行时 WebSocket（Node.js ≥ 22 / Bun）；本包为第三方非官方插件。
