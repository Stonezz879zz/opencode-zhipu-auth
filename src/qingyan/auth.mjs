// 清言网页账号凭证解析、令牌刷新、账号信息、额度与签到。

import {
  DEFAULT_TIMEOUT_MS,
  ENDPOINTS,
  TOKEN_TTL_MS,
} from "./constants.mjs";
import {
  firstNonEmpty,
  formatNumber,
  isObject,
  jwtPayload,
  numberOrNull,
  percentOf,
} from "../common.mjs";
import { cookieSeedFromInput, createCookieJar } from "./cookies.mjs";
import {
  QingyanError,
  requestEnvelope,
} from "./http.mjs";
import { isGuestToken, normalizeDeviceId, newDeviceId } from "./sign.mjs";

export function looksLikeCredential(value) {
  const text = String(value ?? "").trim();
  if (text.length < 20 || /[\s<>]/.test(text)) return false;
  return text.split(".").length >= 3 || /^[A-Za-z0-9._~+/=-]{20,}$/.test(text);
}

/**
 * 从粘贴文本 / Cookie / JSON / CDP Cookie 数组里提取清言凭证。
 * 返回 { refresh?, access?, userId?, deviceId? }。
 */
export function credentialsFromInput(value, depth = 0) {
  if (value === null || value === undefined || depth > 3) return {};

  if (Array.isArray(value) || isObject(value)) {
    const seed = cookieSeedFromInput(value, depth);
    const serializedSeed = Array.isArray(seed)
      ? seed
          .filter((item) => isObject(item) && typeof item.name === "string" && item.value !== undefined)
          .map((item) => `${item.name}=${String(item.value)}`)
          .join("; ")
      : isObject(seed)
        ? Object.entries(seed)
            .filter(([name, entry]) => name && entry !== undefined && entry !== null)
            .map(([name, entry]) => `${name}=${String(entry)}`)
            .join("; ")
        : String(seed ?? "");
    const nested = serializedSeed ? credentialsFromInput(serializedSeed, depth + 1) : {};
    const source = value;
    const refreshText = firstNonEmpty(
      source.refresh_token,
      source.refreshToken,
      source.refresh,
      source.chatglm_refresh_token,
      nested.refresh,
    );
    const accessText = firstNonEmpty(
      source.access_token,
      source.accessToken,
      source.access,
      source.chatglm_token,
      nested.access,
    );
    const out = { ...nested };
    if (looksLikeCredential(refreshText)) out.refresh = refreshText;
    if (looksLikeCredential(accessText)) out.access = accessText;
    const userId = firstNonEmpty(
      source.user_id,
      source.userId,
      source.uid,
      source.chatglm_user_id,
      nested.userId,
    );
    const deviceId = firstNonEmpty(source.device_id, source.deviceId, nested.deviceId);
    const refreshClaims = jwtPayload(out.refresh ?? refreshText);
    const accessClaims = jwtPayload(out.access ?? accessText);
    const resolvedUserId = userId || firstNonEmpty(refreshClaims.uid, accessClaims.uid);
    const resolvedDeviceId =
      normalizeDeviceId(refreshClaims.device_id) ||
      normalizeDeviceId(accessClaims.device_id) ||
      normalizeDeviceId(deviceId) ||
      normalizeDeviceId(nested.deviceId);
    if (resolvedUserId && resolvedUserId.length <= 200 && !/[\s<>]/.test(resolvedUserId)) {
      out.userId = resolvedUserId;
    }
    if (resolvedDeviceId) out.deviceId = resolvedDeviceId;
    return out;
  }

  const raw = String(value).trim();
  if (!raw) return {};

  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const json = JSON.parse(raw);
      if (!isObject(json) && !Array.isArray(json)) return {};
      return credentialsFromInput(json, depth + 1);
    } catch {
      if (raw.startsWith("[")) return {};
    }
  }

  const cookies = parseCookieSafe(raw);
  const out = {};
  const refreshCookie = String(cookies.chatglm_refresh_token ?? "").trim();
  const accessCookie = String(cookies.chatglm_token ?? "").trim();
  const userId = String(cookies.chatglm_user_id ?? "").trim();
  if (looksLikeCredential(refreshCookie)) out.refresh = refreshCookie;
  if (looksLikeCredential(accessCookie)) out.access = accessCookie;
  const refreshClaims = jwtPayload(out.refresh);
  const accessClaims = jwtPayload(out.access);
  const resolvedUserId = userId || firstNonEmpty(refreshClaims.uid, accessClaims.uid);
  const resolvedDeviceId =
    normalizeDeviceId(refreshClaims.device_id) || normalizeDeviceId(accessClaims.device_id);
  if (resolvedUserId && resolvedUserId.length <= 200 && !/[\s<>]/.test(resolvedUserId)) {
    out.userId = resolvedUserId;
  }
  if (resolvedDeviceId) out.deviceId = resolvedDeviceId;
  if (out.refresh || out.access) return out;

  const bearer = raw.replace(/^Bearer\s+/i, "").trim();
  if (!looksLikeCredential(bearer)) return {};
  const payload = jwtPayload(bearer);
  if (payload.type === "access") out.access = bearer;
  else out.refresh = bearer;
  const uid = String(payload.uid ?? "").trim();
  const deviceId = normalizeDeviceId(payload.device_id);
  if (uid && uid.length <= 200 && !/[\s<>]/.test(uid)) out.userId = uid;
  if (deviceId) out.deviceId = deviceId;
  return out;
}

function parseCookieSafe(raw) {
  const out = {};
  const header = String(raw ?? "")
    .trim()
    .replace(/^cookie\s*:\s*/i, "");
  for (const segment of header.split(";")) {
    const index = segment.indexOf("=");
    if (index < 0) continue;
    const key = segment.slice(0, index).trim();
    if (key) out[key] = segment.slice(index + 1).trim();
  }
  return out;
}

export function refreshTokenFromInput(value) {
  return credentialsFromInput(value).refresh ?? "";
}

export function expiresOf(accessToken) {
  const exp = numberOrNull(jwtPayload(accessToken).exp);
  return exp && exp > 0 ? exp * 1000 : Date.now() + TOKEN_TTL_MS;
}

function guestError() {
  return new QingyanError("这是清言访客账号，不能使用网页版积分；请登录真实账号后重试。", {
    kind: "auth",
    status: 401,
    code: "guest_account",
    signIn: "expired",
  });
}

export async function refreshCredential(refreshToken, options = {}) {
  const parsed = credentialsFromInput(refreshToken);
  const token = parsed.refresh || String(refreshToken ?? "").trim();
  if (!looksLikeCredential(token)) {
    throw new QingyanError(
      "没有识别到有效的 chatglm_refresh_token。请粘贴浏览器 Cookie（包含 chatglm_refresh_token）或只粘贴它的值。",
      { kind: "auth", status: 401, code: "invalid_refresh_token", signIn: "expired" },
    );
  }
  const refreshClaims = jwtPayload(token);
  const accessClaims = jwtPayload(parsed.access);
  if (refreshClaims.is_guest === true) throw guestError();

  const deviceId =
    normalizeDeviceId(refreshClaims.device_id) ||
    normalizeDeviceId(parsed.deviceId) ||
    normalizeDeviceId(options.deviceId) ||
    normalizeDeviceId(accessClaims.device_id) ||
    newDeviceId();
  const userId = firstNonEmpty(options.userId, parsed.userId, refreshClaims.uid, accessClaims.uid);
  const jar = options.cookieJar ?? createCookieJar({ seed: cookieSeedFromInput(refreshToken) });
  const result = await requestEnvelope(ENDPOINTS.refresh, {
    method: "POST",
    token,
    body: {},
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    deviceId,
    cookieJar: jar,
    cookies: { refreshToken: token, userId },
    baseURL: options.baseURL,
    authKind: "refresh",
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    now: options.now,
  });
  if (result?.is_guest) throw guestError();

  const access = String(result?.access_token ?? "").trim();
  if (!access) {
    throw new QingyanError("清言刷新接口没有返回 access_token。", {
      kind: "protocol",
      status: 502,
      code: "missing_access_token",
    });
  }
  const refresh = String(result?.refresh_token ?? token).trim();
  const newAccessClaims = jwtPayload(access);
  const rotatedRefreshClaims = jwtPayload(refresh);
  return {
    access,
    refresh,
    expires: expiresOf(access),
    userId: firstNonEmpty(result?.user_id, newAccessClaims.uid, rotatedRefreshClaims.uid, userId),
    deviceId:
      normalizeDeviceId(newAccessClaims.device_id) ||
      normalizeDeviceId(rotatedRefreshClaims.device_id) ||
      deviceId,
    isGuest: false,
    raw: result,
  };
}

export async function fetchUserInfo(accessToken, options = {}) {
  return requestEnvelope(ENDPOINTS.userInfo, {
    method: "GET",
    token: accessToken,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    deviceId: options.deviceId,
    cookieJar: options.cookieJar,
    cookies: {
      accessToken,
      refreshToken: options.refreshToken,
      userId: options.userId ?? options.uid,
    },
    baseURL: options.baseURL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    now: options.now,
  });
}

export async function fetchAvailableModelsV2(accessToken, options = {}) {
  return requestEnvelope(ENDPOINTS.modelsV2, {
    method: "GET",
    token: accessToken,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    deviceId: options.deviceId,
    cookieJar: options.cookieJar,
    cookies: {
      accessToken,
      refreshToken: options.refreshToken,
      userId: options.userId ?? options.uid,
    },
    baseURL: options.baseURL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    now: options.now,
  });
}

export async function fetchAvailableModelsV1(accessToken, options = {}) {
  return requestEnvelope(ENDPOINTS.modelsV1, {
    method: "GET",
    token: accessToken,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    deviceId: options.deviceId,
    cookieJar: options.cookieJar,
    cookies: {
      accessToken,
      refreshToken: options.refreshToken,
      userId: options.userId ?? options.uid,
    },
    baseURL: options.baseURL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    now: options.now,
  });
}

export function planLabel(info) {
  const member = isObject(info?.member_info) ? info.member_info : null;
  if (!member) return "";
  const level = String(member.level ?? "").trim().toLowerCase();
  const active = Number(member.member_status) === 2;
  if (level === "svip") return active ? "SVIP" : "SVIP（已过期）";
  if (level === "vip") return active ? "VIP" : "VIP（已过期）";
  if (level) return active ? level.toUpperCase() : `${level.toUpperCase()}（已过期）`;
  return active ? "会员" : "非会员";
}

/**
 * 清言账号 user/info → Magpie usage。
 * 注意：left_score 的单位就是「积分」本身（清言前端直接显示，不除以 100）。
 */
export function usageFromUserInfo(info, { signIn = "kept" } = {}) {
  const member = isObject(info?.member_info) ? info.member_info : {};
  const windows = [];

  const rawScore = numberOrNull(member.left_score);
  let points;
  if (rawScore !== null) {
    points = Math.max(0, rawScore);
    windows.push({
      name: "积分余额",
      balance: points,
      unit: "积分",
      display: `${formatNumber(points)} 积分`,
    });
  }

  const tokenLeft = percentOf(member.token_left_percent);
  const tokenUsed = percentOf(member.token_usage_percent);
  if (tokenLeft !== null || tokenUsed !== null) {
    const used = tokenUsed ?? Math.max(0, 100 - (tokenLeft ?? 0));
    const remaining = tokenLeft ?? Math.max(0, 100 - used);
    windows.push({
      name: "Token 额度",
      used,
      remaining,
      display: `已用 ${formatNumber(used)}% · 剩余 ${formatNumber(remaining)}%`,
      aside: true,
    });
  }

  const plan = planLabel(info);
  const expiryRaw = numberOrNull(member.member_expiration_time);
  let until;
  if (expiryRaw && expiryRaw > 0) {
    until = expiryRaw < 1e11 ? expiryRaw * 1000 : expiryRaw;
    until = new Date(until).toISOString();
  }

  const user = String(info?.nickname ?? info?.phone ?? info?.username ?? info?._id ?? "").trim();
  return {
    ...(user ? { user } : {}),
    ...(plan ? { plan } : {}),
    ...(until ? { until } : {}),
    ...(points !== undefined ? { balance: `${formatNumber(points)} 积分` } : {}),
    windows,
    signIn,
  };
}

export async function claimDailyScore(accessToken, options = {}) {
  return requestEnvelope(ENDPOINTS.checkin, {
    method: "POST",
    token: accessToken,
    body: undefined,
    contentType: "application/json;charset=UTF-8",
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    deviceId: options.deviceId,
    cookieJar: options.cookieJar,
    cookies: {
      accessToken,
      refreshToken: options.refreshToken,
      userId: options.userId ?? options.uid,
    },
    baseURL: options.baseURL,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    now: options.now,
  });
}

/** 下一个北京时间 0 点（毫秒时间戳），用于签到窗口的重置时间。 */
export function nextBeijingMidnight(now = Date.now()) {
  const day = 24 * 60 * 60 * 1000;
  const offset = 8 * 60 * 60 * 1000;
  return (Math.floor((now + offset) / day) + 1) * day - offset;
}
