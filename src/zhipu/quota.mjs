// 智谱开放平台额度：账户余额（/api/biz/account/query-customer-account-report）
// 与 GLM Coding Plan / Key 配额窗口（/api/monitor/usage/quota/limit）。
// 两个接口都可能对普通 API Key 返回不同结构，解析全部保持容错、失败不阻塞推理。

import { formatNumber, isAbort, isObject, numberOrNull, sanitizeMessage } from "../common.mjs";

const AUTH_HTTP = new Set([401, 403]);
const AUTH_BIZ_CODES = new Set([401, 1000, 1001, 1002, 1003, 1004, 1005]);

function fixed2(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "0.00";
  return number.toFixed(2);
}

function unwrapPayload(body) {
  if (!isObject(body)) return body;
  if (isObject(body.data)) return body.data;
  return body;
}

function payloadCode(body) {
  if (!isObject(body)) return null;
  const raw = body.code ?? body.error?.code ?? body.errorCode ?? body.status;
  if (raw === "success" || raw === "SUCCESS") return 0;
  const code = Number(raw);
  return Number.isFinite(code) ? code : null;
}

function payloadMessage(body) {
  if (!isObject(body)) return "";
  return String(body.msg ?? body.message ?? body.error?.message ?? body.errorMsg ?? "").trim();
}

function isBizAuthFailure(body) {
  if (!isObject(body)) return false;
  if (body.success === false && AUTH_BIZ_CODES.has(payloadCode(body))) return true;
  return AUTH_BIZ_CODES.has(payloadCode(body));
}

async function requestConsoleJson(url, apiKey, { fetchImpl, signal, timeoutMs }) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener?.("abort", onAbort, { once: true });
  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error("timeout"));
        }, timeoutMs)
      : null;
  timer?.unref?.();

  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
        "User-Agent": "magpie-zhipu/0.2.0",
      },
      signal: controller.signal,
      redirect: "error",
    });
    const text = await response.text().catch(() => "");
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // 非 JSON 响应。
    }
    if (response.status === 401 || (response.status !== 403 && isObject(body) && isBizAuthFailure(body))) {
      return { kind: "auth", message: payloadMessage(body) || `HTTP ${response.status}` };
    }
    if (response.status === 403) {
      return { kind: "error", message: payloadMessage(body) || "无权读取该额度接口（HTTP 403）" };
    }
    if (!response.ok) {
      return { kind: "error", message: payloadMessage(body) || `HTTP ${response.status}` };
    }
    if (!isObject(body)) {
      return { kind: "error", message: "额度接口返回了非 JSON 内容" };
    }
    const code = payloadCode(body);
    if (code !== null && code !== 0 && code !== 200) {
      if (isBizAuthFailure(body)) return { kind: "auth", message: payloadMessage(body) || `code ${code}` };
      return { kind: "error", message: payloadMessage(body) || `code ${code}` };
    }
    return { kind: "ok", body };
  } catch (error) {
    if (isAbort(error) && signal?.aborted && !timedOut) throw error;
    if (timedOut) return { kind: "error", message: "请求超时" };
    return { kind: "error", message: sanitizeMessage(error?.message ?? error, [], 160) };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

export function parseWalletReport(body) {
  const data = unwrapPayload(body);
  if (!isObject(data)) return null;
  const balance = numberOrNull(data.balance);
  const available = numberOrNull(data.availableBalance ?? data.available_balance);
  const recharge = numberOrNull(data.rechargeAmount ?? data.recharge_amount);
  const give = numberOrNull(data.giveAmount ?? data.give_amount);
  const spend = numberOrNull(data.totalSpendAmount ?? data.total_spend_amount);
  const frozen = numberOrNull(data.frozenBalance ?? data.frozen_balance);
  if ([balance, available, recharge, give, spend, frozen].every((value) => value === null)) return null;
  return {
    balance: available ?? balance ?? 0,
    rawBalance: balance ?? available ?? 0,
    recharge,
    give,
    spend,
    frozen,
  };
}

function resetsAtMs(value) {
  const number = numberOrNull(value);
  if (number === null || number <= 0) return undefined;
  // 毫秒时间戳（13 位）原样使用；秒级时间戳补成毫秒。
  return number < 1e11 ? number * 1000 : number;
}

function quotaWindowName(limit, type, unitCode, count) {
  if (type === "TIME_LIMIT") return "MCP 月度调用";
  if (unitCode === 3 || (unitCode === undefined && count === 5)) return "5 小时额度";
  if (unitCode === 6) return "每周额度";
  if (type === "TOKENS_LIMIT") return "Token 额度";
  if (type === "CREDIT_LIMIT") return "套餐积分";
  return "调用额度";
}

export function parseQuotaLimit(body) {
  const data = unwrapPayload(body);
  if (!isObject(data)) return { planName: "", windows: [] };
  const planName = String(data.planName ?? data.plan ?? data.plan_type ?? data.packageName ?? data.level ?? "").trim();
  const limits = Array.isArray(data.limits) ? data.limits : Array.isArray(data.list) ? data.list : [];
  const windows = [];
  for (const limit of limits) {
    if (!isObject(limit)) continue;
    const type = String(limit.type ?? "").trim().toUpperCase();
    const unitCode = numberOrNull(limit.unit) ?? undefined;
    const count = numberOrNull(limit.number) ?? undefined;
    const total = numberOrNull(limit.usage ?? limit.total ?? limit.limit);
    const current = numberOrNull(limit.currentValue ?? limit.current_value ?? limit.used);
    let remaining = numberOrNull(limit.remaining);
    if (remaining === null && total !== null && current !== null) remaining = Math.max(0, total - current);
    let used = numberOrNull(limit.percentage);
    if (used === null && total !== null && total > 0 && current !== null) used = (current / total) * 100;
    if (used === null && total !== null && total > 0 && remaining !== null) used = ((total - remaining) / total) * 100;
    if (used !== null) used = Math.max(0, used);

    const unitLabel = type === "TIME_LIMIT" ? "次" : type === "TOKENS_LIMIT" ? "tokens" : "积分";
    const name = quotaWindowName(limit, type, unitCode, count);
    const resetsAt = resetsAtMs(limit.nextResetTime ?? limit.resetTime ?? limit.resetsAt);
    const pctText = used === null ? "" : `${formatNumber(Math.round(used * 10) / 10)}%`;
    const amountText =
      current !== null && total !== null
        ? `${formatNumber(current)} / ${formatNumber(total)} ${unitLabel}`
        : total !== null
          ? `${formatNumber(total)} ${unitLabel}`
          : "";
    const display = [pctText ? `已用 ${pctText}` : "", amountText].filter(Boolean).join(" · ");
    const window = {
      name,
      ...(used !== null ? { used } : {}),
      ...(remaining !== null ? { remaining } : {}),
      ...(current !== null ? { amount: current } : {}),
      ...(total !== null ? { limit: total } : {}),
      unit: unitLabel,
      ...(resetsAt ? { resetsAt } : {}),
      ...(display ? { display } : {}),
      ...(type === "TIME_LIMIT" ? { aside: true } : {}),
    };
    windows.push(window);
  }
  // 未知窗口编码时按重置时间排序命名：最先重置的是短周期，最后是周周期。
  const unknown = windows.filter((w) => w.name === "Token 额度" || w.name === "调用额度");
  if (unknown.length >= 2) {
    const prefix = unknown[0].name === "Token 额度" ? "Token " : "";
    const sorted = [...unknown].sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity));
    sorted[0].name = `${prefix}短周期额度`;
    sorted[sorted.length - 1].name = `${prefix}每周额度`;
  }
  return { planName, windows };
}

export function usageFromZhipu({ wallet = null, quota = null, signIn = "kept" } = {}) {
  const windows = [];
  const quotaWindows = Array.isArray(quota?.windows) ? quota.windows : [];
  for (const item of quotaWindows) windows.push(item);
  const hasQuota = quotaWindows.length > 0;
  if (wallet) {
    const balance = Number(wallet.balance);
    const safeBalance = Number.isFinite(balance) ? Math.max(0, balance) : 0;
    const parts = [];
    if (wallet.recharge !== null && wallet.recharge !== undefined) parts.push(`充值 ¥${fixed2(wallet.recharge)}`);
    if (wallet.give !== null && wallet.give !== undefined) parts.push(`赠金 ¥${fixed2(wallet.give)}`);
    if (wallet.spend !== null && wallet.spend !== undefined) parts.push(`累计消费 ¥${fixed2(wallet.spend)}`);
    windows.push({
      name: "账户余额",
      balance: safeBalance,
      unit: "元",
      display: `¥${fixed2(safeBalance)}${parts.length ? ` · ${parts.join(" · ")}` : ""}`,
      // 同时存在套餐窗口时只展示余额，避免余额为 0 的 Coding Plan 账号被路由判定为已耗尽。
      ...(hasQuota ? { aside: true } : {}),
    });
  }
  if (windows.length === 0) return null;
  const plan = String(quota?.planName ?? "").trim() || (wallet && !hasQuota ? "按量计费" : "GLM");
  return {
    plan,
    ...(wallet ? { balance: `¥${fixed2(wallet.balance)}` } : {}),
    windows,
    signIn,
  };
}

export function deriveConsoleBase(consoleURL, baseURL) {
  if (typeof consoleURL === "string" && consoleURL.trim()) return consoleURL.replace(/\/+$/, "");
  try {
    return new URL(baseURL).origin;
  } catch {
    return "";
  }
}

export async function readZhipuUsage({
  apiKey,
  baseURL,
  consoleURL = "",
  fetchImpl = globalThis.fetch,
  signal,
  timeoutMs = 20_000,
} = {}) {
  if (!apiKey) return { windows: [], error: "未登录智谱开放平台", signIn: "expired" };
  const consoleBase = deriveConsoleBase(consoleURL, baseURL);
  if (!consoleBase) return { windows: [], error: "无法确定智谱开放平台控制台地址", signIn: "kept" };

  const [walletResult, quotaResult] = await Promise.all([
    requestConsoleJson(`${consoleBase}/api/biz/account/query-customer-account-report`, apiKey, {
      fetchImpl,
      signal,
      timeoutMs,
    }),
    requestConsoleJson(`${consoleBase}/api/monitor/usage/quota/limit`, apiKey, {
      fetchImpl,
      signal,
      timeoutMs,
    }),
  ]);

  const wallet = walletResult.kind === "ok" ? parseWalletReport(walletResult.body) : null;
  const quota = quotaResult.kind === "ok" ? parseQuotaLimit(quotaResult.body) : null;

  if (walletResult.kind === "auth" && quotaResult.kind === "auth") {
    const detail = sanitizeMessage(walletResult.message || quotaResult.message, [apiKey], 160);
    return {
      windows: [],
      error: `智谱开放平台 API Key 无效或已过期${detail ? `（${detail}）` : ""}，请重新登录。`,
      signIn: "expired",
    };
  }

  const usage = usageFromZhipu({ wallet, quota, signIn: "kept" });
  if (usage) return usage;

  const reasons = [walletResult, quotaResult]
    .filter((item) => item.kind !== "ok")
    .map((item) => (item.kind === "auth" ? "API Key 认证失败" : item.message))
    .filter(Boolean);
  return {
    windows: [],
    error: `无法读取智谱开放平台额度${reasons.length ? `：${sanitizeMessage(reasons.join("；"), [apiKey], 220)}` : "（账号没有余额或套餐额度）"}`,
    signIn: "kept",
  };
}
