// 智谱清言网页版（zhipu-qingyan）插件工厂：登录方式、令牌轮换、
// 模型目录、额度、每日签到与 Chat Completions 网关。

import {
  BASE,
  BROWSER_RETRY_MS,
  DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
  DEFAULT_BROWSER_LOGIN_TIMEOUT_MS,
  DEFAULT_BROWSER_POLL_MS,
  DEFAULT_OPTIONS,
  DEFAULT_TIMEOUT_MS,
  ICON,
  ID,
  MAX_BROWSER_LOGIN_TIMEOUT_MS,
  MAX_BROWSER_POLL_MS,
  MAX_TIMEOUT_MS,
  MIN_BROWSER_LOGIN_TIMEOUT_MS,
  MIN_BROWSER_POLL_MS,
  MIN_TIMEOUT_MS,
  MODEL_SPECS,
  NAME,
  NPM,
  REFRESH_LEAD_MS,
  WEBSITE,
} from "./constants.mjs";
import {
  abortError,
  clampNumber,
  collectRawOptions,
  firstDefined,
  firstNonEmpty,
  formatNumber,
  isAbort,
  isObject,
  linkSignals,
  normalizeBaseURL,
  numberOrNull,
  sanitizeMessage,
  sleep,
} from "../common.mjs";
import {
  claimDailyScore,
  credentialsFromInput,
  fetchAvailableModelsV1,
  fetchAvailableModelsV2,
  fetchUserInfo,
  nextBeijingMidnight,
  planLabel,
  refreshCredential,
  refreshTokenFromInput,
  usageFromUserInfo,
} from "./auth.mjs";
import {
  cookieSeedFromInput,
  cookiesForHost,
  createCookieJar,
} from "./cookies.mjs";
import {
  harvestBrowserCookies,
  isValidBrowserSession,
  launchSystemBrowser,
} from "./browser.mjs";
import { errorResponse, sendChat } from "./chat.mjs";
import { QingyanError } from "./http.mjs";
import {
  applyLiveDefaults,
  liveCatalogFromV2,
  liveModelsFromV1,
  liveModelsFromV2,
  mergeModelSpecs,
  providerModelsFromSpecs,
  modelCatalog,
  providerModel,
  specForModel,
} from "./models.mjs";
import { isGuestToken, newDeviceId, normalizeDeviceId, resolveDeviceId } from "./sign.mjs";

const OPTION_ALIASES = {
  baseURL: ["baseURL", "baseUrl", "base_url"],
  timeoutMs: ["timeoutMs", "timeout_ms"],
  browserPath: ["browserPath", "browser_path"],
  browserLoginTimeoutMs: ["browserLoginTimeoutMs", "browser_login_timeout_ms"],
  browserPollMs: ["browserPollMs", "browser_poll_ms"],
  useLiveModels: ["useLiveModels", "use_live_models"],
  autoDeleteConversations: ["autoDeleteConversations", "auto_delete_conversations"],
};

const TOGGLE_KEYS = ["use_live_models", "auto_delete_conversations"];

export function normalizeQingyanOptions(raw = {}) {
  const baseURL = normalizeBaseURL(
    firstDefined(raw, OPTION_ALIASES.baseURL),
    "清言网页地址",
    BASE,
  );
  const timeoutMs = clampNumber(
    firstDefined(raw, OPTION_ALIASES.timeoutMs),
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
  );
  const browserLoginTimeoutMs = clampNumber(
    firstDefined(raw, OPTION_ALIASES.browserLoginTimeoutMs),
    MIN_BROWSER_LOGIN_TIMEOUT_MS,
    MAX_BROWSER_LOGIN_TIMEOUT_MS,
    DEFAULT_BROWSER_LOGIN_TIMEOUT_MS,
  );
  const browserPollMs = clampNumber(
    firstDefined(raw, OPTION_ALIASES.browserPollMs),
    MIN_BROWSER_POLL_MS,
    MAX_BROWSER_POLL_MS,
    DEFAULT_BROWSER_POLL_MS,
  );
  const browserPathValue = firstDefined(raw, OPTION_ALIASES.browserPath);
  const browserPath = typeof browserPathValue === "string" ? browserPathValue.trim() : "";
  const bool = (key, fallback) => {
    const value = firstDefined(raw, OPTION_ALIASES[key]);
    return typeof value === "boolean" ? value : fallback;
  };
  return {
    baseURL,
    timeoutMs,
    browserPath,
    browserLoginTimeoutMs,
    browserPollMs,
    useLiveModels: bool("useLiveModels", DEFAULT_OPTIONS.useLiveModels),
    autoDeleteConversations: bool("autoDeleteConversations", DEFAULT_OPTIONS.autoDeleteConversations),
  };
}

export function resolveQingyanOptions(input, explicitOptions) {
  return normalizeQingyanOptions(collectRawOptions(input, explicitOptions, ID, TOGGLE_KEYS));
}

function markResponseSignIn(response, signIn) {
  const headers = new Headers(response.headers);
  headers.set("x-magpie-sign-in", signIn);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function missingLoginError() {
  return new QingyanError("智谱清言账号未登录，请重新登录。", {
    kind: "auth",
    status: 401,
    code: "sign_in_required",
    signIn: "expired",
  });
}

function markUnrefreshable(error, auth) {
  if (error instanceof QingyanError && error.kind === "auth" && !String(auth?.refresh ?? "").trim()) {
    error.signIn = "expired";
  }
  return error;
}

export function authMetadata(auth) {
  return isObject(auth?.metadata) ? auth.metadata : {};
}

function authDeviceIdRaw(auth) {
  const metadata = authMetadata(auth);
  const access = jwtPayloadSafe(auth?.access);
  const refresh = jwtPayloadSafe(auth?.refresh);
  return (
    normalizeDeviceId(metadata.deviceId) ||
    normalizeDeviceId(auth?.deviceId) ||
    normalizeDeviceId(access.device_id) ||
    normalizeDeviceId(refresh.device_id) ||
    ""
  );
}

function jwtPayloadSafe(token) {
  try {
    const parts = String(token ?? "").split(".");
    if (parts.length < 2 || !parts[1]) return {};
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function authUserId(auth) {
  const metadata = authMetadata(auth);
  const access = jwtPayloadSafe(auth?.access);
  const refresh = jwtPayloadSafe(auth?.refresh);
  return firstNonEmpty(metadata.uid, auth?.uid, access.uid, refresh.uid);
}

function authDeviceId(auth) {
  return authDeviceIdRaw(auth) || normalizeDeviceId(authMetadata(auth).deviceId) || newDeviceId();
}

export function createPlugin(explicitOptions, input) {
  const options = resolveQingyanOptions(input, explicitOptions);
  const baseURL = options.baseURL;
  const fetchImpl = explicitOptions?.fetchImpl ?? globalThis.fetch;
  const client = input?.client;
  if (typeof fetchImpl !== "function") throw new Error("智谱清言网页版插件需要一个 fetch 实现");

  const liveToggles = () => {
    const raw = collectRawOptions(input, explicitOptions, ID, TOGGLE_KEYS);
    const bool = (names, fallback) => {
      for (const name of names) {
        if (typeof raw?.[name] === "boolean") return raw[name];
      }
      return fallback;
    };
    return {
      useLiveModels: bool(["useLiveModels", "use_live_models"], options.useLiveModels),
      autoDeleteConversations: bool(
        ["autoDeleteConversations", "auto_delete_conversations"],
        options.autoDeleteConversations,
      ),
    };
  };

  const cookieJars = new Map();
  const renewalInFlight = new Map();
  const renewed = new Map();
  let activeBrowserLogin = null;

  const jarKey = (auth) => {
    const userId = authUserId(auth);
    const deviceId = authDeviceIdRaw(auth);
    return (
      userId ||
      String(auth?.accountId ?? "").trim() ||
      deviceId ||
      String(auth?.refresh ?? "").trim() ||
      String(auth?.access ?? "").trim()
    );
  };

  const rememberJar = (auth, jar) => {
    const key = jarKey(auth);
    if (!key || !jar) return jar;
    if (cookieJars.has(key)) cookieJars.delete(key);
    cookieJars.set(key, jar);
    while (cookieJars.size > 32) cookieJars.delete(cookieJars.keys().next().value);
    return jar;
  };

  const jarFor = (auth) => {
    const key = jarKey(auth);
    let jar = key ? cookieJars.get(key) : undefined;
    if (!jar) {
      jar = createCookieJar();
      if (key) rememberJar(auth, jar);
    }
    return jar;
  };

  const rememberLoginJar = (result, jar) => {
    if (result?.type !== "success" || !jar) return;
    rememberJar(
      {
        type: "oauth",
        access: result.access,
        refresh: result.refresh,
        uid: result.uid,
        accountId: result.accountId,
        metadata: result.metadata,
      },
      jar,
    );
  };

  const latestAuth = (auth) => {
    let current = auth;
    const seen = new Set();
    for (let index = 0; index < 16 && current?.refresh && !seen.has(current.refresh); index += 1) {
      seen.add(current.refresh);
      const hit = renewed.get(current.refresh);
      if (!hit) break;
      current = hit.auth;
    }
    return current;
  };

  const saveAuth = async (auth) => {
    if (typeof client?.auth?.set !== "function") return undefined;
    let error;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await sleep(100 * attempt);
      try {
        await client.auth.set({ path: { id: ID }, body: auth });
        return true;
      } catch (caught) {
        error = caught;
      }
    }
    try {
      await client.app?.log?.({
        body: {
          service: ID,
          level: "error",
          message: `保存刷新后的清言登录态失败：${sanitizeMessage(error?.message ?? error, [auth?.access, auth?.refresh], 200)}`,
        },
      });
    } catch {
      // 日志不可用时仍保留内存里的新令牌，下次请求继续尝试保存。
    }
    return false;
  };

  const inAccountLock = async (fn) => {
    const lock = client?.auth?.lock;
    if (typeof lock !== "function") return fn(undefined);
    let ran = false;
    let out;
    await lock.call(client.auth, { path: { id: ID } }, async (stored) => {
      ran = true;
      out = await fn(stored);
    });
    return ran ? out : fn(undefined);
  };

  const makeAuth = (previous, credential) => {
    const prior = isObject(previous) ? previous : {};
    const metadata = authMetadata(prior);
    const userId = firstNonEmpty(credential.userId, authUserId(prior));
    const deviceId = normalizeDeviceId(credential.deviceId) || authDeviceIdRaw(prior) || newDeviceId();
    return {
      ...prior,
      type: "oauth",
      access: credential.access,
      refresh: credential.refresh,
      expires: credential.expires,
      ...(prior.accountId || !userId ? {} : { accountId: userId }),
      ...(prior.uid || !userId ? {} : { uid: userId }),
      metadata: {
        ...metadata,
        source: "qingyan-web",
        ...(userId ? { uid: userId } : {}),
        deviceId,
      },
    };
  };

  const spendRenewal = (auth, cookieJar, signal) => {
    const base = latestAuth(auth);
    const refreshToken = String(base?.refresh ?? "").trim();
    if (!refreshToken) {
      return Promise.reject(
        new QingyanError("清言登录态已失效，请重新登录。", {
          kind: "auth",
          status: 401,
          code: "missing_refresh_token",
          signIn: "expired",
        }),
      );
    }
    const pending = renewalInFlight.get(refreshToken);
    if (pending) return pending;
    const run = (async () => {
      const credential = await refreshCredential(refreshToken, {
        fetchImpl,
        baseURL,
        signal,
        deviceId: authDeviceId(base),
        userId: authUserId(base),
        cookieJar,
        timeoutMs: options.timeoutMs,
      });
      const next = makeAuth(base, credential);
      rememberJar(next, cookieJar);
      if (renewed.size >= 64) renewed.delete(renewed.keys().next().value);
      renewed.set(refreshToken, { auth: next, at: Date.now() });
      return next;
    })().finally(() => renewalInFlight.delete(refreshToken));
    renewalInFlight.set(refreshToken, run);
    return run;
  };

  const refreshForRequest = async (getAuthFallback, expected, cookieJar, signal) => {
    return await inAccountLock(async (stored) => {
      const canonical =
        stored?.type === "oauth" && (stored.access || stored.refresh)
          ? stored
          : await Promise.resolve()
              .then(() => getAuthFallback?.())
              .catch(() => undefined);
      const resolved = latestAuth(canonical?.type === "oauth" ? canonical : expected);
      const wanted = latestAuth(expected);
      if (resolved?.access && (resolved.access !== wanted?.access || resolved.refresh !== wanted?.refresh)) {
        rememberJar(resolved, cookieJar);
        return resolved;
      }
      const next = await spendRenewal(resolved || expected, cookieJar, signal);
      await saveAuth(next);
      return next;
    });
  };

  const authDue = (auth) => {
    if (!String(auth?.access ?? "").trim()) return true;
    const expires = Number(auth?.expires);
    return Boolean(auth?.refresh) && Number.isFinite(expires) && expires > 0 && expires <= Date.now() + REFRESH_LEAD_MS;
  };

  const hostFields = (auth) => ({
    access: auth.access,
    refresh: auth.refresh,
    expires: auth.expires,
    ...(auth.accountId ? { accountId: auth.accountId } : {}),
    ...(auth.uid ? { uid: auth.uid } : {}),
    ...(auth.email ? { email: auth.email } : {}),
    ...(isObject(auth.metadata) ? { metadata: auth.metadata } : {}),
  });

  const completeLogin = async (raw, { signal, cookieJar } = {}) => {
    const parsed = credentialsFromInput(raw);
    const refreshToken = parsed.refresh || refreshTokenFromInput(raw);
    if (!refreshToken) {
      return {
        type: "failed",
        error: "没有识别到 chatglm_refresh_token。请从浏览器开发者工具复制整条 Cookie，或只复制 chatglm_refresh_token 的值。",
      };
    }
    if (isGuestToken(refreshToken)) {
      return { type: "failed", error: "这是清言访客账号，不能使用网页版积分。请登录真实账号。" };
    }
    const jar = cookieJar ?? createCookieJar({ seed: cookieSeedFromInput(raw) });
    const credential = await refreshCredential(refreshToken, {
      fetchImpl,
      baseURL,
      signal,
      cookieJar: jar,
      deviceId: parsed.deviceId,
      userId: parsed.userId,
      timeoutMs: options.timeoutMs,
    });
    const info = await fetchUserInfo(credential.access, {
      fetchImpl,
      baseURL,
      signal,
      deviceId: credential.deviceId,
      cookieJar: jar,
      refreshToken: credential.refresh,
      userId: credential.userId,
      timeoutMs: options.timeoutMs,
    });
    if (info?.is_guest) {
      return { type: "failed", error: "这是清言访客账号，不能使用网页版积分。请登录真实账号。" };
    }
    const uid = firstNonEmpty(info?._id, credential.userId);
    const nickname = String(info?.nickname ?? "").trim();
    const phone = String(info?.phone ?? "").trim();
    const plan = planLabel(info);
    const display = nickname || phone || (uid ? `清言用户 ${uid.slice(-6)}` : "清言用户");
    const metadata = {
      source: "qingyan-web",
      ...(uid ? { uid } : {}),
      ...(nickname ? { nickname } : {}),
      ...(phone ? { phone } : {}),
      deviceId: normalizeDeviceId(credential.deviceId) || newDeviceId(),
      ...(plan ? { plan } : {}),
    };
    return {
      type: "success",
      access: credential.access,
      refresh: credential.refresh,
      expires: credential.expires,
      accountId: display,
      ...(uid ? { uid } : {}),
      ...(nickname || phone ? { email: nickname || phone } : {}),
      metadata,
    };
  };

  const harvestBrowserLogin = async (session, signal) => {
    return await harvestBrowserCookies({
      session,
      baseURL,
      timeoutMs: options.browserLoginTimeoutMs,
      pollMs: options.browserPollMs,
      retryMs: BROWSER_RETRY_MS,
      signal,
      validate: async ({ refreshToken, cookies }) => {
        const jar = createCookieJar({ seed: cookies });
        const result = await completeLogin({ refresh_token: refreshToken, cookies }, { signal, cookieJar: jar });
        return { result, jar };
      },
    });
  };

  const cancelActiveBrowserLogin = () => {
    const active = activeBrowserLogin;
    if (!active) return;
    activeBrowserLogin = null;
    try {
      active.cancel();
    } catch {
      // 忽略。
    }
  };

  const launchBrowser = async (args) => {
    if (typeof explicitOptions?.browserLauncher === "function") return await explicitOptions.browserLauncher(args);
    return await launchSystemBrowser(args);
  };

  const browserLoginMethod = () => ({
    type: "oauth",
    label: "浏览器登录智谱清言（推荐）",
    async authorize(_inputs, context = {}) {
      const signal = context?.signal;
      cancelActiveBrowserLogin();
      const loginUrl = `${baseURL}/`;
      let session;
      try {
        session = await launchBrowser({
          baseURL,
          loginUrl,
          browserPath: options.browserPath,
          launchTimeoutMs: explicitOptions?.browserLaunchTimeoutMs ?? DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
          signal,
          ...(isObject(explicitOptions?.browserLauncherOptions) ? explicitOptions.browserLauncherOptions : {}),
        });
      } catch (error) {
        if (isAbort(error)) return { type: "failed", error: "登录已取消。" };
        return { type: "failed", error: sanitizeMessage(error?.message ?? error, [], 500) };
      }
      if (!isValidBrowserSession(session)) {
        try {
          await session?.close?.();
        } catch {
          // 忽略。
        }
        return { type: "failed", error: "浏览器登录启动器没有返回有效的会话。" };
      }

      const controller = new AbortController();
      let finished = false;
      let timer;
      const closeSession = async () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        if (activeBrowserLogin?.session === session) activeBrowserLogin = null;
        try {
          await session.close();
        } catch {
          // 忽略。
        }
      };
      const active = {
        session,
        cancel() {
          if (!controller.signal.aborted) controller.abort(abortError());
          void closeSession();
        },
      };
      activeBrowserLogin = active;
      timer = setTimeout(() => {
        if (!controller.signal.aborted) controller.abort(new Error("浏览器登录超时"));
        void closeSession();
      }, options.browserLoginTimeoutMs + 60_000);
      timer.unref?.();

      if (signal?.aborted) {
        active.cancel();
        return { type: "failed", error: "登录已取消。" };
      }

      return {
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "已打开专用浏览器窗口。请在窗口中登录智谱清言（手机号、验证码或扫码）；登录成功后插件会自动读取登录态并关闭窗口。",
        async callback(_code, callbackContext = {}) {
          const combined = linkSignals(callbackContext?.signal, controller.signal, signal);
          try {
            const harvested = await harvestBrowserLogin(session, combined);
            if (harvested?.result?.type === "success") rememberLoginJar(harvested.result, harvested.jar);
            return harvested?.result ?? { type: "failed", error: "登录未完成。" };
          } catch (error) {
            if (isAbort(error)) return { type: "failed", error: "登录已取消，已关闭浏览器登录窗口。" };
            return { type: "failed", error: sanitizeMessage(error?.message ?? error, [], 500) };
          } finally {
            await closeSession();
          }
        },
      };
    },
  });

  const pasteLoginMethod = () => ({
    type: "oauth",
    label: "粘贴清言 Cookie / refresh_token",
    prompts: [
      {
        type: "password",
        key: "cookie",
        message: "浏览器登录 chatglm.cn 后，从开发者工具复制整条 Cookie（需包含 chatglm_refresh_token）",
        placeholder: "chatglm_refresh_token=...; chatglm_user_id=...",
        validate: (value) =>
          refreshTokenFromInput(value)
            ? undefined
            : "Cookie 里必须包含 chatglm_refresh_token，或直接粘贴它的值。",
      },
    ],
    async authorize(inputs, context = {}) {
      const raw = String(inputs?.cookie ?? inputs?.token ?? "").trim();
      const signal = context?.signal;
      return {
        url: "",
        opened: true,
        instructions: "正在验证清言登录态…",
        method: "auto",
        async callback(_code, callbackContext = {}) {
          try {
            const jar = createCookieJar({ seed: cookieSeedFromInput(raw) });
            const result = await completeLogin(raw, {
              signal: callbackContext?.signal ?? signal,
              cookieJar: jar,
            });
            if (result?.type === "success") rememberLoginJar(result, jar);
            return result;
          } catch (error) {
            if (isAbort(error)) return { type: "failed", error: "登录已取消。" };
            return { type: "failed", error: sanitizeMessage(error?.message ?? error, [], 500) };
          }
        },
      };
    },
  });

  const authJar = (auth) => jarFor(auth);

  return {
    async config(cfg) {
      if (!cfg.provider || typeof cfg.provider !== "object") cfg.provider = {};
      cfg.provider[ID] ??= {
        name: NAME,
        npm: NPM,
        api: baseURL,
        website: WEBSITE,
        models: modelCatalog(baseURL),
      };
    },

    auth: {
      provider: ID,
      icon: ICON,
      maxConcurrency: 1,
      refreshLead: REFRESH_LEAD_MS,
      rotating: true,
      options: [
        {
          key: "use_live_models",
          label: "实时读取账号模型目录",
          description: "登录后按账号实际可用的清言网页模型（main_chat）合并到模型列表",
          default: DEFAULT_OPTIONS.useLiveModels,
        },
        {
          key: "auto_delete_conversations",
          label: "自动删除临时会话",
          description: "每次对话结束后删除清言网页上创建的临时会话",
          default: DEFAULT_OPTIONS.autoDeleteConversations,
        },
      ],

      methods: [browserLoginMethod(), pasteLoginMethod()],

      async refresh(auth, _provider, refreshOptions = {}) {
        if (auth?.type !== "oauth" || !auth.refresh) return undefined;
        const cookieJar = authJar(auth);
        const latest = latestAuth(auth);
        if (latest?.access && (latest.access !== auth.access || latest.refresh !== auth.refresh)) {
          rememberJar(latest, cookieJar);
          return hostFields(latest);
        }
        const next = await spendRenewal(auth, cookieJar, refreshOptions?.signal);
        return hostFields(next);
      },

      async loader(getAuth) {
        const initial = await getAuth();
        if (initial?.type !== "oauth" || (!initial.access && !initial.refresh)) return {};
        jarFor(initial);
        return {
          baseURL,
          apiKey: "zhipu-qingyan",
          async fetch(input, init = {}) {
            const stored = await getAuth();
            if (stored?.type !== "oauth" || (!stored.access && !stored.refresh)) {
              return errorResponse(missingLoginError());
            }
            const cookieJar = jarFor(stored);
            const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
            let active = latestAuth(stored);
            let didRenew = active.access !== stored.access || active.refresh !== stored.refresh;
            let renewedForRequest = false;
            if (didRenew) await saveAuth(active);

            if (active.refresh && authDue(active)) {
              try {
                active = await refreshForRequest(getAuth, active, cookieJar, signal);
                didRenew = true;
                renewedForRequest = true;
              } catch (error) {
                return errorResponse(markUnrefreshable(error, active));
              }
            }
            if (!active.access) {
              return errorResponse(
                new QingyanError("智谱清言账号缺少访问令牌，请重新登录。", {
                  kind: "auth",
                  status: 401,
                  code: "sign_in_required",
                  signIn: active.refresh ? "" : "expired",
                }),
              );
            }

            const retryInput = input instanceof Request ? input.clone() : input;
            const toggles = liveToggles();
            const response = await sendChat(input, init, active, {
              baseURL,
              fetchImpl,
              cookieJar,
              deviceId: authDeviceId(active),
              userId: authUserId(active),
              autoDeleteConversations: toggles.autoDeleteConversations,
            });

            if (response.status === 401 && renewedForRequest) {
              return markResponseSignIn(response, "expired");
            }
            if (response.status === 401 && active.refresh) {
              let refreshed;
              try {
                refreshed = await refreshForRequest(getAuth, active, cookieJar, signal);
              } catch (error) {
                return errorResponse(markUnrefreshable(error, active));
              }
              const retry = await sendChat(retryInput, init, refreshed, {
                baseURL,
                fetchImpl,
                cookieJar,
                deviceId: authDeviceId(refreshed),
                userId: authUserId(refreshed),
                autoDeleteConversations: toggles.autoDeleteConversations,
              });
              if (retry.status === 401) return markResponseSignIn(retry, "expired");
              if (retry.ok) return markResponseSignIn(retry, "renewed");
              return retry;
            }
            if (response.status === 401) return markResponseSignIn(response, "expired");
            if (response.ok && didRenew) return markResponseSignIn(response, "renewed");
            return response;
          },
        };
      },

      async usage(getAuth, _provider, usageOptions = {}) {
        const stored = await getAuth();
        if (stored?.type !== "oauth" || (!stored.access && !stored.refresh)) {
          return { error: "未登录智谱清言", windows: [], signIn: "expired" };
        }
        const cookieJar = jarFor(stored);
        const signal = usageOptions?.signal;
        let active = latestAuth(stored);
        let didRenew = active.access !== stored.access || active.refresh !== stored.refresh;
        let refreshTried = false;
        if (didRenew) await saveAuth(active);

        const read = (auth) =>
          fetchUserInfo(auth.access, {
            fetchImpl,
            baseURL,
            signal,
            deviceId: authDeviceIdRaw(auth) || undefined,
            cookieJar,
            refreshToken: auth.refresh,
            userId: authUserId(auth),
            timeoutMs: options.timeoutMs,
          });

        try {
          if (active.refresh && authDue(active)) {
            refreshTried = true;
            active = await refreshForRequest(getAuth, active, cookieJar, signal);
            didRenew = true;
          }
          if (!active.access) throw missingLoginError();
          let info;
          try {
            info = await read(active);
          } catch (error) {
            if (error instanceof QingyanError && error.kind === "auth" && active.refresh) {
              refreshTried = true;
              active = await refreshForRequest(getAuth, active, cookieJar, signal);
              didRenew = true;
              info = await read(active);
            } else {
              throw error;
            }
          }
          if (info?.is_guest) {
            return {
              error: "清言访客账号不能使用网页版积分，请登录真实账号。",
              windows: [],
              signIn: "expired",
            };
          }
          return usageFromUserInfo(info, { signIn: didRenew ? "renewed" : "kept" });
        } catch (error) {
          const refused =
            error?.signIn === "expired" ||
            (error instanceof QingyanError && error.kind === "auth" && (refreshTried || !active.refresh));
          return {
            error: sanitizeMessage(error?.message ?? error, [stored.access, stored.refresh], 300),
            windows: [],
            signIn: refused ? "expired" : "kept",
          };
        }
      },

      async checkin(getAuth, _provider) {
        const stored = await getAuth();
        if (stored?.type !== "oauth" || (!stored.access && !stored.refresh)) {
          return { outcome: "failed", message: "未登录智谱清言" };
        }
        const cookieJar = jarFor(stored);
        let active = latestAuth(stored);
        let didRenew = false;
        if (active.access !== stored.access || active.refresh !== stored.refresh) await saveAuth(active);
        const read = (auth) =>
          claimDailyScore(auth.access, {
            fetchImpl,
            baseURL,
            deviceId: authDeviceIdRaw(auth) || undefined,
            cookieJar,
            refreshToken: auth.refresh,
            userId: authUserId(auth),
            timeoutMs: options.timeoutMs,
          });
        try {
          if (active.refresh && authDue(active)) {
            active = await refreshForRequest(getAuth, active, cookieJar, undefined);
            didRenew = true;
          }
          if (!active.access) {
            return { outcome: "failed", message: "智谱清言账号缺少访问令牌，请重新登录。", signIn: "expired" };
          }
          let result;
          try {
            result = await read(active);
          } catch (error) {
            if (error instanceof QingyanError && error.kind === "auth" && active.refresh) {
              active = await refreshForRequest(getAuth, active, cookieJar, undefined);
              didRenew = true;
              result = await read(active);
            } else {
              throw error;
            }
          }
          const rawScore = numberOrNull(
            result?.score ?? result?.points ?? result?.reward ?? result?.credit ?? result?.left_score,
          );
          const score = rawScore ?? 0;
          const until = nextBeijingMidnight();
          const signIn = didRenew ? "renewed" : "kept";
          if (score > 0) {
            return {
              outcome: "claimed",
              credit: score,
              message: `每日签到成功，+${formatNumber(score)} 积分`,
              until,
              signIn,
            };
          }
          return { outcome: "done", message: "今日已签到", until, signIn };
        } catch (error) {
          const message = sanitizeMessage(error?.message ?? error, [stored.access, stored.refresh], 300);
          if (/访客|guest/i.test(message)) return { outcome: "ineligible", message, signIn: "kept" };
          if (/已签到|已领取|已经签|今日.*签|重复/.test(message)) {
            return { outcome: "done", message: "今日已签到", until: nextBeijingMidnight(), signIn: "kept" };
          }
          const refused =
            error?.signIn === "expired" ||
            (error instanceof QingyanError && error.kind === "auth" && !active.refresh);
          return {
            outcome: "failed",
            message,
            ...(refused ? { signIn: "expired" } : {}),
          };
        }
      },
    },

    provider: {
      id: ID,
      async models(provider, context = {}) {
        let modelBaseURL = baseURL;
        try {
          modelBaseURL = normalizeBaseURL(provider?.api ?? baseURL, "清言网页地址", baseURL);
        } catch {
          modelBaseURL = baseURL;
        }
        const toggles = liveToggles();
        const staticModels = () => providerModelsFromSpecs(MODEL_SPECS, modelBaseURL);
        const auth = context?.auth ?? context;
        if (!toggles.useLiveModels || auth?.type !== "oauth" || (!auth.access && !auth.refresh)) {
          return staticModels();
        }
        const cookieJar = jarFor(auth);
        const signal = context?.signal;
        let active = latestAuth(auth);
        let didRenew = active.access !== auth.access || active.refresh !== auth.refresh;
        if (didRenew) await saveAuth(active);
        const opts = (current) => ({
          fetchImpl,
          baseURL: modelBaseURL,
          signal,
          deviceId: authDeviceIdRaw(current) || undefined,
          cookieJar,
          refreshToken: current.refresh,
          userId: authUserId(current),
          timeoutMs: options.timeoutMs,
        });
        const fallback = (reason) => {
          const models = staticModels();
          models[Symbol.for("magpie.fellBack")] = true;
          models[Symbol.for("magpie.fellBackWhy")] =
            `清言模型列表读取失败：${sanitizeMessage(reason, [auth.access, auth.refresh], 260)}`;
          return models;
        };
        const readLive = async (current) => {
          const v2 = await fetchAvailableModelsV2(current.access, opts(current));
          const parsed = liveCatalogFromV2(v2);
          if (Object.keys(parsed.specs).length) return parsed;
          try {
            const v1 = await fetchAvailableModelsV1(current.access, opts(current));
            const main = liveModelsFromV1(v1);
            return {
              main,
              specs: main,
              collections: { agent: {}, agentmore: {}, engine: {} },
              defaults: {},
            };
          } catch (error) {
            if (error instanceof QingyanError && error.kind === "auth") throw error;
            return { main: {}, specs: {}, collections: {}, defaults: {} };
          }
        };

        try {
          if (active.refresh && authDue(active)) {
            active = await refreshForRequest(async () => auth, active, cookieJar, signal);
            didRenew = true;
          }
          if (!active.access) {
            const models = staticModels();
            return models;
          }
          let live;
          try {
            live = await readLive(active);
          } catch (error) {
            if (error instanceof QingyanError && error.kind === "auth" && active.refresh) {
              active = await refreshForRequest(async () => auth, active, cookieJar, signal);
              live = await readLive(active);
              didRenew = true;
            } else {
              throw error;
            }
          }
          if (!live || Object.keys(live.specs ?? {}).length === 0) return staticModels();
          const merged = applyLiveDefaults(mergeModelSpecs(MODEL_SPECS, live.specs), live);
          return providerModelsFromSpecs(merged, modelBaseURL);
        } catch (error) {
          if (error instanceof QingyanError && error.kind === "auth") {
            error.signIn = "expired";
            throw error;
          }
          if (error?.signIn === "expired") throw error;
          return fallback(error?.message ?? error);
        }
      },
    },
  };
}

export async function ZhipuQingyanPlugin(input, options = {}) {
  return createPlugin(options, input);
}
