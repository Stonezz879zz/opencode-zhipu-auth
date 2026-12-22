// 清言网页请求签名：当前网页/桌面客户端使用带校验位的时间戳与 md5 签名。
//
// 前端实现（chatglm.cn 与 original.chatglm.cn 的当前客户端一致）：
//   timestamp = Date.now().toString()，把倒数第二位替换为
//               (各位数字之和 - 倒数第二位) % 10，使全部数字之和 ≡ 0 (mod 10)
//   nonce     = 32 位小写 hex
//   X-Sign    = md5(`${timestamp}-${nonce}-${SIGN_SECRET}`)

import { createHash, randomUUID } from "node:crypto";
import { SIGN_SECRET, WEB_CLIENT_HEADERS, WEB_USER_AGENT } from "./constants.mjs";
import { jwtPayload } from "../common.mjs";

export function md5(value) {
  return createHash("md5").update(value).digest("hex");
}

export function randomHex() {
  return randomUUID().replace(/-/g, "");
}

export function signedTimestamp(now = Date.now()) {
  const raw = String(Math.trunc(Number(now)));
  if (raw.length < 2) return raw;
  const digits = raw.split("").map(Number);
  const sum = digits.reduce((total, digit) => total + digit, 0);
  const check = (sum - digits[digits.length - 2]) % 10;
  return raw.slice(0, -2) + String(check) + raw.slice(-1);
}

export function generateSign(now = Date.now(), nonce = randomHex()) {
  const timestamp = signedTimestamp(now);
  return { timestamp, nonce, sign: md5(`${timestamp}-${nonce}-${SIGN_SECRET}`) };
}

const HEX32 = /^[0-9a-fA-F]{32}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 服务端只接受 32 位十六进制或标准 UUID 形式的 X-Device-Id。 */
export function normalizeDeviceId(value) {
  const text = String(value ?? "").trim();
  if (HEX32.test(text) || UUID.test(text)) return text;
  return "";
}

export function newDeviceId() {
  return randomHex();
}

export function resolveDeviceId(value) {
  return normalizeDeviceId(value) || newDeviceId();
}

export function isGuestToken(token) {
  return jwtPayload(token).is_guest === true;
}

function headerValue(value) {
  return String(value ?? "").replace(/[\r\n]/g, "");
}

export function webHeaders({
  baseURL,
  token = "",
  accept = "application/json, text/plain, */*",
  deviceId = "",
  cookie = "",
  contentType = "",
  now,
} = {}) {
  const sign = generateSign(now);
  const headers = {
    Accept: accept,
    ...WEB_CLIENT_HEADERS,
    Origin: baseURL,
    Referer: `${baseURL}/`,
    "User-Agent": WEB_USER_AGENT,
    "X-Device-Id": resolveDeviceId(deviceId),
    "X-Request-Id": randomHex(),
    "X-Nonce": sign.nonce,
    "X-Sign": sign.sign,
    "X-Timestamp": sign.timestamp,
  };
  if (contentType) headers["Content-Type"] = contentType;
  if (cookie) headers.Cookie = cookie;
  for (const key of Object.keys(headers)) headers[key] = headerValue(headers[key]);
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}
