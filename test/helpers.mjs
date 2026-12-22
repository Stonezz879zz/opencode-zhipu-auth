import { ZhipuPlugin, ZhipuQingyanPlugin } from "../index.mjs";

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

export function sseResponse(frames, headers = {}) {
  const body = frames
    .map((frame) => (typeof frame === "string" ? frame : `data: ${JSON.stringify(frame)}\n\n`))
    .join("");
  return new Response(body, {
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  });
}

export function jwt(payload, header = { alg: "HS256", typ: "JWT" }) {
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${enc(header)}.${enc(payload)}.${"s".repeat(20)}`;
}

export function nowSeconds(offset = 0) {
  return Math.floor(Date.now() / 1000) + offset;
}

export function fakeCredential(prefix = "credential") {
  return [prefix, "aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"].join("-");
}

export function hostClient(initialAuth, { lockCalls = true } = {}) {
  let stored = structuredClone(initialAuth);
  const saves = [];
  const logs = [];
  const client = {
    auth: {
      lock: async (_options, fn) => {
        if (!lockCalls) return undefined;
        return await fn(structuredClone(stored));
      },
      set: async ({ body }) => {
        stored = structuredClone(body);
        saves.push(structuredClone(body));
        return { data: true };
      },
    },
    app: {
      log: async (entry) => {
        logs.push(entry);
        return { data: true };
      },
    },
  };
  return {
    client,
    get stored() {
      return stored;
    },
    saves,
    logs,
  };
}

export async function makeZhipu(fetchImpl = async () => jsonResponse({ ok: true }), options = {}) {
  return ZhipuPlugin({}, { fetchImpl, ...options });
}

export async function makeZhipuLoader(
  fetchImpl,
  initialAuth = { type: "api", key: "sk-zhipu-test-key-123456" },
  options = {},
) {
  const plugin = await makeZhipu(fetchImpl, options);
  let auth = initialAuth;
  const loader = await plugin.auth.loader(async () => auth);
  return {
    plugin,
    loader,
    getAuth: async () => auth,
    setAuth(next) {
      auth = next;
    },
  };
}

export async function makeQingyan(fetchImpl = async () => jsonResponse({ ok: true }), options = {}) {
  return ZhipuQingyanPlugin({}, { fetchImpl, ...options });
}

export async function makeQingyanLoader(
  fetchImpl,
  auth = { type: "oauth", access: "access-token-0123456789", refresh: "refresh-token-0123456789" },
  options = {},
) {
  const plugin = await makeQingyan(fetchImpl, options);
  let current = auth;
  const loader = await plugin.auth.loader(async () => current);
  return {
    plugin,
    loader,
    setAuth(next) {
      current = next;
    },
  };
}

export function fakeBrowserLauncher(cookies = [], { alive = true } = {}) {
  const state = { launches: [], closes: 0, alive };
  const launcher = async (args) => {
    state.launches.push(args);
    return {
      async cookies() {
        if (!state.alive) return [];
        return typeof cookies === "function" ? await cookies(state) : cookies;
      },
      isAlive: () => state.alive,
      async close() {
        state.closes += 1;
        state.alive = false;
      },
    };
  };
  launcher.state = state;
  return launcher;
}

export function openaiChunk(content) {
  return {
    id: "chatcmpl-upstream",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  };
}
