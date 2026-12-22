// 智谱清言浏览器登录：拉起系统 Chromium（Chrome / Edge / Chromium / Brave）
// 的一次性临时 profile + 回环 DevTools 端口，用户登录后通过 CDP Storage.getCookies
// 读取包含 HttpOnly 在内的 Cookie，完成后关闭浏览器并删除临时 profile。

import { execFileSync, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join, posix, win32 } from "node:path";

import {
  DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
} from "./constants.mjs";
import { abortError, isObject } from "../common.mjs";
import { cookiesForHost } from "./cookies.mjs";
import { isGuestToken } from "./sign.mjs";

const CLEAN_ENV_KEYS = [
  "__COMPAT_LAYER",
  "COMPAT_LAYER",
  "CHROME_HEADLESS",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
];

const WINDOWS_DEFAULT_BROWSER_SCRIPT = String.raw`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$choice = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction SilentlyContinue
if ($choice.ProgId) {
  $command = Get-ItemProperty ('Registry::HKEY_CLASSES_ROOT\' + $choice.ProgId + '\shell\open\command') -ErrorAction SilentlyContinue
  if ($command -and $command.'(default)') { $command.'(default)' }
}
`;

export function cleanBrowserEnv(env = process.env) {
  const clean = { ...env };
  for (const key of CLEAN_ENV_KEYS) delete clean[key];
  return clean;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal.reason);
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal.reason));
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal.reason));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function plainSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseWindowsBrowserCommand(command) {
  const match = /^(?:"([^"]+\.exe)"|(.+?\.exe))(?:\s|$)/i.exec(String(command ?? "").trim());
  const candidate = (match?.[1] ?? match?.[2] ?? "").trim();
  return candidate && /^(chrome|msedge|chromium|brave)\.exe$/i.test(win32.basename(candidate))
    ? candidate
    : undefined;
}

function probeWindowsDefaultBrowser(env) {
  if (process.platform !== "win32") return "";
  try {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DEFAULT_BROWSER_SCRIPT],
      { encoding: "utf8", timeout: 5000, windowsHide: true, env, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    return "";
  }
}

function resolveExplicitBrowser(raw, env, path) {
  let file = String(raw ?? "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!file) return "";
  if (/^~[\\/]/.test(file)) file = path.join(env.HOME || env.USERPROFILE || homedir(), file.slice(2));
  return path.resolve(file);
}

function installedBrowserPaths({ platform, env }) {
  if (platform === "win32") {
    const roots = [...new Set(
      [env.PROGRAMFILES, env.ProgramFiles, env["PROGRAMFILES(X86)"], env["ProgramFiles(x86)"], env.LOCALAPPDATA]
        .filter((value) => typeof value === "string" && value.trim()),
    )];
    const files = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Chromium", "Application", "chrome.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ];
    return roots.flatMap((root) => files.map((parts) => win32.join(root, ...parts)));
  }
  if (platform === "darwin") {
    const roots = ["/Applications", env.HOME ? posix.join(env.HOME, "Applications") : ""].filter(Boolean);
    const apps = [
      ["Google Chrome", "Google Chrome"],
      ["Microsoft Edge", "Microsoft Edge"],
      ["Chromium", "Chromium"],
      ["Brave Browser", "Brave Browser"],
    ];
    return roots.flatMap((root) =>
      apps.map(([app, executable]) => posix.join(root, `${app}.app`, "Contents", "MacOS", executable)),
    );
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/brave-browser",
    "/snap/bin/chromium",
    "/opt/google/chrome/chrome",
  ];
}

export function findBrowserExecutable({
  browserPath = "",
  env = process.env,
  platform = process.platform,
  exists = isFile,
  registeredCommand,
} = {}) {
  const path = platform === "win32" ? win32 : posix;
  const explicitRaw =
    (typeof browserPath === "string" && browserPath.trim()) ||
    env.ZHIPU_BROWSER_PATH ||
    env.ZHIPU_BROWSER ||
    "";
  if (explicitRaw) {
    const explicit = resolveExplicitBrowser(explicitRaw, env, path);
    if (exists(explicit)) return explicit;
    throw new Error(
      `指定的浏览器可执行文件不存在：${explicit}（来自 browser_path 或 ZHIPU_BROWSER_PATH）。请检查路径，或留空让插件自动查找 Chrome / Edge。`,
    );
  }

  const candidates = [];
  if (platform === "win32") {
    const command = registeredCommand !== undefined ? registeredCommand : probeWindowsDefaultBrowser(env);
    const registered = parseWindowsBrowserCommand(command);
    if (registered) candidates.push(registered);
  }
  candidates.push(...installedBrowserPaths({ platform, env }));

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (exists(candidate)) return candidate;
  }
  throw new Error(
    "找不到可用的系统 Chromium 浏览器（Chrome / Edge / Chromium / Brave）。请安装其中一个，或通过插件选项 browser_path / 环境变量 ZHIPU_BROWSER_PATH 指定可执行文件；也可以改用「粘贴清言 Cookie / refresh_token」登录。",
  );
}

export function browserArgs({ executable, profileDir, loginUrl }) {
  if (!profileDir || typeof profileDir !== "string") throw new TypeError("browserArgs needs a profile directory");
  if (typeof loginUrl !== "string" || !/^https?:\/\//i.test(loginUrl)) {
    throw new TypeError("browserArgs needs an http(s) login URL");
  }
  const base = String(executable ?? "").split(/[\\/]+/).pop() ?? "";
  const edge = /^(msedge|microsoft[ -]edge)(?:\.exe)?$/i.test(base);
  return [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--window-size=1280,900",
    "--new-window",
    ...(edge ? ["--edge-skip-compat-layer-relaunch"] : []),
    loginUrl,
  ];
}

function isLoopbackWs(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

async function openCdp(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 10_000, signal } = {}) {
  if (typeof WebSocketImpl !== "function") {
    throw new Error("当前运行时没有 WebSocket，浏览器登录需要 Node.js 22+ 或 Bun；请改用「粘贴清言 Cookie / refresh_token」登录。");
  }
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    let opened = false;
    let closed = false;
    let seq = 0;
    const pending = new Map();

    const failPending = (error) => {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
    };
    const cleanupSignal = () => signal?.removeEventListener?.("abort", onAbort);
    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      try {
        ws.close();
      } catch {
        // 忽略。
      }
      reject(error);
    };
    const onAbort = () => finishReject(abortError(signal.reason));
    const timer = setTimeout(() => finishReject(new Error("连接浏览器调试端口超时")), timeoutMs);

    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      opened = true;
      clearTimeout(timer);
      cleanupSignal();
      resolve({
        send(method, params = {}, { timeoutMs: commandTimeoutMs = 5000 } = {}) {
          return new Promise((resolveSend, rejectSend) => {
            if (!opened || closed) {
              rejectSend(new Error("浏览器调试连接已关闭"));
              return;
            }
            const id = ++seq;
            const timeout = setTimeout(() => {
              pending.delete(id);
              rejectSend(new Error(`浏览器调试命令超时：${method}`));
            }, commandTimeoutMs);
            pending.set(id, { resolve: resolveSend, reject: rejectSend, timer: timeout });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch (error) {
              clearTimeout(timeout);
              pending.delete(id);
              rejectSend(error);
            }
          });
        },
        close() {
          if (closed) return;
          closed = true;
          opened = false;
          failPending(new Error("浏览器调试连接已关闭"));
          try {
            ws.close();
          } catch {
            // 忽略。
          }
        },
        isOpen() {
          return opened && !closed;
        },
      });
    });

    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
      } catch {
        return;
      }
      if (!message?.id || !pending.has(message.id)) return;
      const item = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error) item.reject(new Error(message.error.message || "浏览器调试命令失败"));
      else item.resolve(message.result ?? {});
    });

    ws.addEventListener("error", () => {
      opened = false;
      closed = true;
      failPending(new Error("浏览器调试连接错误"));
      if (!settled) finishReject(new Error("无法连接浏览器调试端口"));
    });

    ws.addEventListener("close", () => {
      opened = false;
      closed = true;
      failPending(new Error("浏览器调试连接已关闭"));
      if (!settled) finishReject(new Error("浏览器调试连接在建立前关闭"));
    });

    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export async function removeBrowserProfile(profileDir) {
  if (!profileDir) return;
  try {
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    // 尽力清理，残留文件锁由系统释放。
  }
}

async function waitForDevTools({ profileDir, executable, launchTimeoutMs, signal, spawnState, httpFetch }) {
  const deadline = Date.now() + launchTimeoutMs;
  const devtoolsFile = join(profileDir, "DevToolsActivePort");
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    if (spawnState.error) throw new Error(`无法启动系统浏览器（${executable}）：${spawnState.error.message}`);
    try {
      const text = await readFile(devtoolsFile, "utf8");
      const port = Number(String(text).split(/\r?\n/)[0]);
      if (port > 0) {
        const response = await httpFetch(`http://127.0.0.1:${port}/json/version`, {
          redirect: "error",
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const version = await response.json();
          if (typeof version?.webSocketDebuggerUrl === "string" && version.webSocketDebuggerUrl) {
            return { port, wsUrl: version.webSocketDebuggerUrl, version };
          }
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" && signal?.aborted) throw abortError(signal.reason);
      // DevTools 端口尚未就绪。
    }
    await sleep(120, signal);
  }
  throw new Error(
    `浏览器启动超时：${Math.round(launchTimeoutMs / 1000)} 秒内没有等到 DevTools 调试端口（${executable}）。请确认浏览器能正常启动后重试，或改用「粘贴清言 Cookie / refresh_token」。`,
  );
}

/**
 * 启动一次性 Chromium 登录窗口；调用方负责在 finally 中 close()。
 * 返回 { loginUrl, executable, profileDir, cookies(), isAlive(), close() }。
 */
export async function launchSystemBrowser({
  baseURL = "https://chatglm.cn",
  loginUrl,
  browserPath = "",
  env = process.env,
  platform = process.platform,
  launchTimeoutMs = DEFAULT_BROWSER_LAUNCH_TIMEOUT_MS,
  signal,
  registeredCommand,
} = {}) {
  throwIfAborted(signal);
  const executable = findBrowserExecutable({ browserPath, env, platform, registeredCommand });
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("当前运行时没有 WebSocket，浏览器登录需要 Node.js 22+ 或 Bun；请改用「粘贴清言 Cookie / refresh_token」登录。");
  }
  const targetUrl =
    typeof loginUrl === "string" && loginUrl
      ? loginUrl
      : `${String(baseURL || "https://chatglm.cn").replace(/\/+$/, "")}/`;
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error("浏览器登录页地址必须是 http(s) URL");

  const profileDir = await mkdtemp(join(tmpdir(), "magpie-zhipu-login-"));
  let child = null;
  let cdp = null;
  const spawnState = { error: null };

  try {
    const args = browserArgs({ executable, profileDir, loginUrl: targetUrl });
    try {
      child = spawn(executable, args, {
        env: cleanBrowserEnv(env),
        stdio: "ignore",
        detached: false,
        windowsHide: false,
      });
      child.once("error", (error) => {
        spawnState.error = error;
      });
    } catch (error) {
      throw new Error(`无法启动系统浏览器（${executable}）：${error?.message ?? error}`);
    }

    const devtools = await waitForDevTools({
      profileDir,
      executable,
      launchTimeoutMs,
      signal,
      spawnState,
      httpFetch: globalThis.fetch,
    });
    if (!isLoopbackWs(devtools.wsUrl)) {
      throw new Error("浏览器返回的 DevTools 地址不是本机回环地址，已拒绝连接。");
    }
    cdp = await openCdp(devtools.wsUrl, { timeoutMs: 10_000, signal });
  } catch (error) {
    try {
      cdp?.close?.();
    } catch {
      // 忽略。
    }
    try {
      if (child && child.exitCode === null) child.kill();
    } catch {
      // 忽略。
    }
    await removeBrowserProfile(profileDir);
    throw error;
  }

  let closing = null;
  let closed = false;
  const close = () => {
    if (closing) return closing;
    closed = true;
    closing = (async () => {
      try {
        await cdp.send("Browser.close", {}, { timeoutMs: 2000 });
      } catch {
        try {
          if (child && child.exitCode === null) child.kill();
        } catch {
          // 忽略。
        }
      }
      try {
        cdp.close();
      } catch {
        // 忽略。
      }
      await plainSleep(80);
      try {
        if (child && child.exitCode === null) child.kill();
      } catch {
        // 忽略。
      }
      await removeBrowserProfile(profileDir);
    })();
    return closing;
  };

  return {
    loginUrl: targetUrl,
    executable,
    profileDir,
    async cookies() {
      if (closed || !cdp.isOpen()) return [];
      const result = await cdp.send("Storage.getCookies", {}, { timeoutMs: 8000 });
      return Array.isArray(result?.cookies) ? result.cookies : [];
    },
    isAlive() {
      return !closed && cdp.isOpen();
    },
    close,
  };
}

export function cookieHeaderFromCookies(cookies, baseURL, { now = Date.now() } = {}) {
  const applicable = cookiesForHost(cookies, baseURL, { now });
  return applicable.map((cookie) => `${cookie.name.trim()}=${cookie.value}`).join("; ");
}

/**
 * 轮询浏览器 Cookies 直到得到非访客 refresh_token 并通过 validate，或超时/窗口关闭/取消。
 * validate({ refreshToken, cookies, cookieHeader }) 返回 { result, jar } 且 result.type === "success"。
 */
export async function harvestBrowserCookies({
  session,
  baseURL,
  timeoutMs,
  pollMs,
  retryMs = 5000,
  signal,
  validate,
} = {}) {
  if (!session || typeof session.cookies !== "function") throw new Error("浏览器登录会话无效");
  if (typeof validate !== "function") throw new TypeError("harvestBrowserCookies needs a validate function");
  const deadline = Date.now() + timeoutMs;
  let lastToken = "";
  let lastAttemptAt = 0;
  let lastError = null;
  for (;;) {
    if (signal?.aborted) throw abortError(signal.reason);
    if (Date.now() >= deadline) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1000));
      const why = lastError ? `（最近状态：${String(lastError?.message ?? lastError).replace(/[\r\n]+/g, " ").slice(0, 180)}）` : "";
      throw new Error(`浏览器登录超时：${seconds} 秒内未检测到有效的智谱清言登录态${why}，已关闭登录窗口，请重新登录。`);
    }
    if (typeof session.isAlive === "function" && !session.isAlive()) {
      throw new Error("浏览器登录窗口已关闭，登录未完成，请重新登录。");
    }
    let browserCookies = [];
    try {
      browserCookies = await session.cookies();
    } catch (error) {
      if (signal?.aborted) throw abortError(signal.reason);
      if (typeof session.isAlive === "function" && !session.isAlive()) {
        throw new Error("浏览器登录窗口已关闭，登录未完成，请重新登录。");
      }
      lastError = error;
      browserCookies = [];
    }
    if (signal?.aborted) throw abortError(signal.reason);

    const applicable = cookiesForHost(browserCookies, baseURL);
    const refreshCookie =
      applicable.find((cookie) => cookie.name === "chatglm_refresh_token" && cookie.value) ||
      (Array.isArray(browserCookies)
        ? browserCookies.find((cookie) => cookie?.name === "chatglm_refresh_token" && cookie?.value)
        : undefined);
    const token = String(refreshCookie?.value ?? "").trim();
    if (token) {
      if (isGuestToken(token)) {
        // 新/旧清言网页在未登录时也会下发访客令牌；继续等待真实账号登录。
        lastError = new Error("当前仍是清言访客账号，请完成真实账号登录。");
      } else {
        const now = Date.now();
        const retry = token === lastToken ? retryMs : 0;
        if (token !== lastToken || now - lastAttemptAt >= retry) {
          lastToken = token;
          lastAttemptAt = now;
          const seed = applicable.length ? applicable : browserCookies;
          try {
            const result = await validate({
              refreshToken: token,
              cookies: seed,
              cookieHeader: cookieHeaderFromCookies(seed, baseURL),
            });
            if (result?.result?.type === "success") return result;
            lastError = new Error(result?.result?.error || "登录校验失败");
          } catch (error) {
            if ((error?.name === "AbortError" || error?.code === "ABORT_ERR") || signal?.aborted) throw error;
            lastError = error;
          }
        }
      }
    }
    await sleep(pollMs, signal);
  }
}

export function isValidBrowserSession(session) {
  return isObject(session) && typeof session.cookies === "function" && typeof session.close === "function";
}
