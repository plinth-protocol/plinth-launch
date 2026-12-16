// PLINTH LAUNCH /rpc edge proxy (v1.0.2, EXAMPLE CODE - not deployed; no account created).
// Why: the public RPC api.mainnet-beta.solana.com answers 403 to any POST that carries a browser
// Origin header (measured 2026-12-16). The browser posts to its own origin /rpc; this Worker
// forwards the JSON-RPC body from the edge (server-side fetch: no Origin, no cookies, no client IP).
//
// Keyless and spend-free: no private key, no signing, no fee sponsoring. sendTransaction only relays
// a transaction the user's wallet already signed. Optional private RPC URL lives in a Worker secret.
//
// Guards, in order: method/path -> geo (shared table ../geo_rules.mjs) -> Origin (own site only) ->
// per-IP rate limit -> body size -> JSON-RPC shape -> method allowlist + params -> SDN check on
// sendTransaction (fee payer and every static account key) -> upstream (private first, public fallback).
import { isBlockedGeo, cfGeo } from "../geo_rules.mjs";
import { SDN_SOLANA_ADDRESSES } from "./sdn_sol.mjs";

/** Exactly what web/src/send.ts calls (grep rpc\.[a-z]* in web/src). getBalance etc. are refused. */
export const ALLOWED_METHODS = ["getLatestBlockhash", "getSignatureStatuses", "getBlockHeight", "getAccountInfo", "sendTransaction"];
export const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
/** a 1232 B tx is 1644 base64 chars; the largest legitimate body is ~1.8 KB */
export const MAX_BODY_BYTES = 4096;
export const ORIGIN_AUTH_HEADER = "x-plinth-origin-auth";

// Upstream order: optional private RPC key -> our own API origin (/rpc relay, shared secret; the public Solana RPC
// refuses Cloudflare Worker egress) -> public RPC. Only https URLs are used.
export function rpcUpstreams(env) {
  const out = [];
  const ok = (u) => typeof u === "string" && u.startsWith("https://");
  if (ok(env?.PRIVATE_RPC_URL)) out.push({ url: env.PRIVATE_RPC_URL, headers: {} });
  if (ok(env?.ORIGIN_URL) && typeof env?.ORIGIN_SECRET === "string" && env.ORIGIN_SECRET.length >= 32)
    out.push({ url: env.ORIGIN_URL.replace(/\/+$/, "") + "/rpc", headers: { [ORIGIN_AUTH_HEADER]: env.ORIGIN_SECRET } });
  const pub = env?.PUBLIC_RPC_URL || PUBLIC_RPC;
  if (ok(pub)) out.push({ url: pub, headers: {} });
  return out;
}
export const MAX_TX_B64 = 1700;
export const FALLBACK_LIMIT = { limit: 120, periodMs: 60_000 };

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = "1" + s;
  }
  return s;
}

function b64decode(s) {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function shortvec(buf, off) {
  let len = 0, size = 0;
  for (;;) {
    if (off + size >= buf.length) throw new Error("truncated");
    const b = buf[off + size];
    len |= (b & 0x7f) << (7 * size);
    size++;
    if ((b & 0x80) === 0) break;
    if (size > 3) throw new Error("bad shortvec");
  }
  return [len, size];
}

/** Static account keys of a serialized (legacy or v0) transaction; [0] is the fee payer. */
export function staticKeysOfTx(raw) {
  const [nSig, a] = shortvec(raw, 0);
  let o = a + 64 * nSig;
  if (o >= raw.length) throw new Error("truncated");
  if (raw[o] & 0x80) o += 1; // versioned message prefix
  o += 3; // header
  const [nKeys, b] = shortvec(raw, o);
  o += b;
  if (nKeys < 1 || o + 32 * nKeys > raw.length) throw new Error("truncated");
  const keys = [];
  for (let i = 0; i < nKeys; i++) keys.push(base58Encode(raw.subarray(o + 32 * i, o + 32 * (i + 1))));
  return keys;
}

// ---- per-IP rate limit: Workers Rate Limiting binding if present, else best-effort in-isolate window ----
const memo = new Map();
export function _resetMemoryLimiter() {
  memo.clear();
}
async function allow(env, ip, now) {
  if (env?.RPC_LIMITER?.limit) return (await env.RPC_LIMITER.limit({ key: ip })).success;
  const w = memo.get(ip);
  if (!w || now - w.start >= FALLBACK_LIMIT.periodMs) {
    if (memo.size > 5000) memo.clear(); // bound memory
    memo.set(ip, { start: now, n: 1 });
    return true;
  }
  w.n++;
  return w.n <= FALLBACK_LIMIT.limit;
}

function allowedOrigins(env, request) {
  const list = String(env?.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [new URL(request.url).origin];
}

function rpcError(status, id, code, message, origin) {
  const h = { "content-type": "application/json", "cache-control": "no-store", vary: "Origin" };
  if (origin) h["access-control-allow-origin"] = origin;
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), { status, headers: h });
}

function validParams(method, params) {
  if (params !== undefined && !Array.isArray(params)) return "params must be an array";
  const p = params ?? [];
  switch (method) {
    case "getLatestBlockhash":
    case "getBlockHeight":
      return p.length <= 1 ? null : "too many params";
    case "getSignatureStatuses":
      return Array.isArray(p[0]) && p[0].length >= 1 && p[0].length <= 4 && p[0].every((s) => typeof s === "string" && s.length <= 90) && p.length <= 2 ? null : "getSignatureStatuses: 1-4 signatures";
    case "getAccountInfo":
      return typeof p[0] === "string" && p[0].length <= 44 && p.length <= 2 ? null : "getAccountInfo: one address";
    case "sendTransaction":
      if (typeof p[0] !== "string" || p[0].length > MAX_TX_B64) return "sendTransaction: base64 tx too large";
      if (p.length > 2) return "too many params";
      if ((p[1]?.encoding ?? "base58") !== "base64") return "sendTransaction: base64 encoding required";
      return null;
    default:
      return "method not allowed";
  }
}

/** Only fields the web needs; getAccountInfo is forced to an empty dataSlice (existence check only). */
function rewrite(body) {
  const out = { jsonrpc: "2.0", id: body.id ?? null, method: body.method };
  if (body.params !== undefined) out.params = body.params;
  if (body.method === "getAccountInfo") {
    const cfg = typeof out.params[1] === "object" && out.params[1] !== null ? out.params[1] : {};
    out.params = [out.params[0], { commitment: cfg.commitment ?? "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }];
  }
  return out;
}

export async function handleRpc(request, env = {}, deps = {}) {
  const f = deps.fetch ?? fetch;
  const now = (deps.now ?? Date.now)();
  const origin = request.headers.get("origin");
  const okOrigins = allowedOrigins(env, request);
  const originOk = origin !== null && okOrigins.includes(origin);
  const corsOrigin = originOk ? origin : null;

  if (request.method === "OPTIONS") {
    if (!originOk) return new Response(null, { status: 403, headers: { vary: "Origin" } });
    return new Response(null, {
      status: 204,
      headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, solana-client", "access-control-max-age": "600", vary: "Origin" },
    });
  }
  if (request.method !== "POST") return rpcError(405, null, -32600, "POST only", corsOrigin);
  if (isBlockedGeo(cfGeo(request))) return rpcError(451, null, -32000, "not available in your region", corsOrigin);
  if (!originOk) return rpcError(403, null, -32000, "origin not allowed", null);

  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  if (!(await allow(env, ip, now))) return rpcError(429, null, -32005, "rate limited; retry in a minute", corsOrigin);

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return rpcError(413, null, -32600, "body too large", corsOrigin);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > MAX_BODY_BYTES) return rpcError(413, null, -32600, "body too large", corsOrigin);

  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(buf));
  } catch {
    return rpcError(400, null, -32700, "parse error", corsOrigin);
  }
  if (Array.isArray(body)) return rpcError(400, null, -32600, "batch requests are not allowed", corsOrigin);
  if (!body || typeof body !== "object" || body.jsonrpc !== "2.0" || typeof body.method !== "string") return rpcError(400, null, -32600, "invalid request", corsOrigin);
  if (!ALLOWED_METHODS.includes(body.method)) return rpcError(403, body.id, -32601, `method ${String(body.method).slice(0, 40)} not allowed`, corsOrigin);
  const bad = validParams(body.method, body.params);
  if (bad) return rpcError(400, body.id, -32602, bad, corsOrigin);

  if (body.method === "sendTransaction") {
    let keys;
    try {
      keys = staticKeysOfTx(b64decode(body.params[0]));
    } catch {
      return rpcError(400, body.id, -32602, "sendTransaction: malformed transaction", corsOrigin);
    }
    const hit = keys.find((k) => SDN_SOLANA_ADDRESSES.has(k));
    if (hit) return rpcError(403, body.id, -32000, `transaction refused: ${hit === keys[0] ? "fee payer" : "an account"} is on the OFAC SDN list`, corsOrigin);
  }

  const upstreams = rpcUpstreams(env);
  const payload = JSON.stringify(rewrite(body));
  for (const u of upstreams) {
    try {
      const r = await f(u.url, { method: "POST", headers: { "content-type": "application/json", ...u.headers }, body: payload });
      if (r.status >= 500 || r.status === 429 || r.status === 403 || r.status === 401) {
        await r.body?.cancel?.();
        continue;
      }
      return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store", vary: "Origin", ...(corsOrigin ? { "access-control-allow-origin": corsOrigin } : {}) } });
    } catch {
      /* next upstream */
    }
  }
  return rpcError(502, body.id, -32603, "upstream RPC unavailable", corsOrigin);
}
