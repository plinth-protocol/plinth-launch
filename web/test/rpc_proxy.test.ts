// v1.0.2: /rpc edge proxy (edge/rpc-proxy/rpc_proxy.mjs) unit tests - no network, no wrangler/miniflare.
// Run: node --test test/rpc_proxy.test.ts
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { handleRpc, ALLOWED_METHODS, MAX_BODY_BYTES, staticKeysOfTx, base58Encode, _resetMemoryLimiter } from "../edge/rpc-proxy/rpc_proxy.mjs";
import { SDN_SOLANA_ADDRESSES, SDN_SOURCE } from "../edge/rpc-proxy/sdn_sol.mjs";
import * as edge from "../edge/geo_rules.mjs";
import * as front from "../src/geo.ts";

const SITE = "https://launch.example";
const PUB = "https://api.mainnet-beta.solana.com";
import { SYNTHETIC as VEC } from "./synthetic_wallet_txs.ts"; // synthetic signed txs (fixed test seeds)
const realTx = Object.values(VEC.txs)[0].tx;

type Call = { url: string; body: any; headers: Record<string, string> };
function upstream(behave: (url: string) => Response | Promise<Response> = () => Response.json({ jsonrpc: "2.0", id: 1, result: "ok" })) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return behave(url);
  };
  return { calls, fetch };
}
function req(body: unknown, o: { origin?: string | null; country?: string; regionCode?: string; region?: string; ip?: string; method?: string; raw?: string; headers?: Record<string, string> } = {}) {
  const h: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": o.ip ?? "203.0.113.7", ...(o.headers ?? {}) };
  if (o.origin !== null) h.origin = o.origin ?? SITE;
  const method = o.method ?? "POST";
  const r = new Request(`${SITE}/rpc`, { method, headers: h, body: method === "POST" ? (o.raw ?? JSON.stringify(body)) : undefined });
  Object.defineProperty(r, "cf", { value: { country: o.country ?? "KR", regionCode: o.regionCode ?? null, region: o.region ?? null } });
  return r;
}
const rpc = (method: string, params?: unknown[]) => ({ jsonrpc: "2.0", id: 7, method, ...(params ? { params } : {}) });
const SIG = "5fpodLMqH4qKZQYivtinxaj2Y5v8AsaVByqnATLqr1oB9roTAKQxQoA751nqiZT935EvMoJJz2YbQgg7xR55STdP";
const GOOD: [string, unknown[]][] = [
  ["getLatestBlockhash", [{ commitment: "confirmed" }]],
  ["getSignatureStatuses", [[SIG]]],
  ["getBlockHeight", [{ commitment: "confirmed" }]],
  ["getAccountInfo", ["EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ", { encoding: "base64", commitment: "confirmed" }]],
  ["sendTransaction", [realTx, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }]],
];

beforeEach(() => _resetMemoryLimiter());

test("allowlist = exactly the RPC methods web/src/send.ts calls", () => {
  const src = fs.readFileSync(new URL("../src/send.ts", import.meta.url), "utf8");
  const used = [...new Set([...src.matchAll(/\brpc\.(\w+)\(/g)].map((m) => (m[1] === "sendRawTransaction" ? "sendTransaction" : m[1])))].sort();
  assert.deepEqual([...ALLOWED_METHODS].sort(), used);
});

test("allowed methods are forwarded to the public RPC without Origin/cookies/IP; CORS echoes our origin", async () => {
  for (const [m, p] of GOOD) {
    const u = upstream();
    const r = await handleRpc(req(rpc(m, p)), {}, { fetch: u.fetch });
    assert.equal(r.status, 200, m);
    assert.equal(r.headers.get("access-control-allow-origin"), SITE);
    assert.equal(u.calls.length, 1);
    assert.equal(u.calls[0].url, PUB);
    assert.deepEqual(Object.keys(u.calls[0].headers), ["content-type"], "no origin, cookie or client IP forwarded");
    assert.equal(u.calls[0].body.method, m);
  }
});

test("getAccountInfo is forced to an empty dataSlice (existence check only)", async () => {
  const u = upstream();
  await handleRpc(req(rpc("getAccountInfo", ["EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ", { encoding: "jsonParsed", commitment: "confirmed" }])), {}, { fetch: u.fetch });
  assert.deepEqual(u.calls[0].body.params[1], { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } });
});

test("refused methods and shapes never reach the upstream", async () => {
  const u = upstream();
  for (const m of ["getBalance", "getProgramAccounts", "requestAirdrop", "simulateTransaction", "getTokenLargestAccounts", "getBlock", "__proto__"]) {
    const r = await handleRpc(req(rpc(m, [])), {}, { fetch: u.fetch });
    assert.equal(r.status, 403, m);
    assert.equal((await r.json()).error.code, -32601);
  }
  const cases: [unknown, number][] = [
    [[rpc("getBlockHeight")], 400], // batch
    [{ id: 1, method: "getBlockHeight" }, 400], // no jsonrpc
    [rpc("getSignatureStatuses", [[SIG, SIG, SIG, SIG, SIG]]), 400], // > 4 sigs
    [rpc("getAccountInfo", [["a"]]), 400],
    [rpc("sendTransaction", [realTx]), 400], // default base58 encoding refused
    [rpc("sendTransaction", ["A".repeat(1800), { encoding: "base64" }]), 400],
    [rpc("sendTransaction", ["AAAA", { encoding: "base64" }]), 400], // malformed
    [rpc("getBlockHeight", { commitment: "confirmed" } as unknown as unknown[]), 400],
  ];
  for (const [b, st] of cases) assert.equal((await handleRpc(req(b), {}, { fetch: u.fetch })).status, st, JSON.stringify(b).slice(0, 60));
  assert.equal((await handleRpc(req(null, { raw: "{not json" }), {}, { fetch: u.fetch })).status, 400);
  assert.equal((await handleRpc(req(null, { method: "GET" }), {}, { fetch: u.fetch })).status, 405);
  assert.equal(u.calls.length, 0);
});

test("body size cap: declared and actual", async () => {
  const u = upstream();
  const big = JSON.stringify({ ...rpc("getBlockHeight"), pad: "x".repeat(MAX_BODY_BYTES) });
  assert.equal((await handleRpc(req(null, { raw: big }), {}, { fetch: u.fetch })).status, 413);
  const declared = req(rpc("getBlockHeight"), { headers: { "content-length": String(MAX_BODY_BYTES + 1) } });
  assert.equal((await handleRpc(declared, {}, { fetch: u.fetch })).status, 413);
  assert.equal(u.calls.length, 0);
});

test("CORS: only our own origin (or ALLOWED_ORIGINS); preflight", async () => {
  const u = upstream();
  const b = rpc("getBlockHeight");
  assert.equal((await handleRpc(req(b, { origin: "https://evil.example" }), {}, { fetch: u.fetch })).status, 403);
  const noOrigin = await handleRpc(req(b, { origin: null }), {}, { fetch: u.fetch });
  assert.equal(noOrigin.status, 403);
  assert.equal(noOrigin.headers.get("access-control-allow-origin"), null);
  const env = { ALLOWED_ORIGINS: "https://a.example, https://b.example" };
  assert.equal((await handleRpc(req(b, { origin: "https://b.example" }), env, { fetch: u.fetch })).status, 200);
  assert.equal((await handleRpc(req(b, { origin: SITE }), env, { fetch: u.fetch })).status, 403, "env list replaces the default");
  const pre = await handleRpc(req(null, { method: "OPTIONS" }), {}, { fetch: u.fetch });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), SITE);
  assert.equal((await handleRpc(req(null, { method: "OPTIONS", origin: "https://evil.example" }), {}, { fetch: u.fetch })).status, 403);
  assert.equal(u.calls.length, 1);
});

test("geo: US + territories, Tor, OFAC countries and Ukrainian regions blocked (451); others pass", async () => {
  const u = upstream();
  const b = rpc("getBlockHeight");
  const blocked = [{ country: "US" }, { country: "PR" }, { country: "GU" }, { country: "VI" }, { country: "AS" }, { country: "MP" }, { country: "UM" }, { country: "T1" }, { country: "CU" }, { country: "IR" }, { country: "KP" }, { country: "SY" },
    { country: "UA", regionCode: "43" }, { country: "UA", regionCode: "40" }, { country: "UA", regionCode: "14" }, { country: "UA", regionCode: "09" }, { country: "UA", regionCode: "UA-43" },
    { country: "UA", region: "Autonomous Republic of Crimea" }, { country: "RU", region: "Republic of Crimea" }, { country: "RU", region: "Sevastopol" }, { country: "UA", region: "Luhansk Oblast" }];
  for (const g of blocked) assert.equal((await handleRpc(req(b, g), {}, { fetch: u.fetch })).status, 451, JSON.stringify(g));
  const pass = [{ country: "KR" }, { country: "GB" }, { country: "UA", regionCode: "30", region: "Kyiv City" }, { country: "UA", regionCode: "46", region: "Lviv Oblast" }, { country: "RU", regionCode: "MOW", region: "Moscow" }, { country: "XX" }, { country: "DE", region: "Donetsk" }];
  for (const g of pass) assert.equal((await handleRpc(req(b, g), {}, { fetch: u.fetch })).status, 200, JSON.stringify(g));
  assert.equal(u.calls.length, pass.length);
});

test("geo table parity: edge/geo_rules.mjs == src/geo.ts (site edges and /rpc share it)", () => {
  assert.deepEqual(edge.US_AND_TERRITORIES, [...front.US_AND_TERRITORIES]);
  assert.deepEqual(edge.OFAC_COMPREHENSIVE, [...front.OFAC_COMPREHENSIVE]);
  assert.deepEqual(edge.BLOCKED_COUNTRIES, [...front.BLOCKED_COUNTRIES]);
  assert.deepEqual(edge.BLOCKED_REGIONS, front.BLOCKED_REGIONS);
  assert.deepEqual(edge.BLOCKED_REGION_NAMES, [...front.BLOCKED_REGION_NAMES]);
  assert.deepEqual(edge.BLOCKED_REGION_NAME_COUNTRIES, [...front.BLOCKED_REGION_NAME_COUNTRIES]);
  const countries = ["US", "us", "PR", "CU", "IR", "KP", "SY", "UA", "RU", "KR", "T1", "XX", "", "UM", "DE"];
  const regions = [null, "43", "UA-40", "14", "09", "30", "MOW"];
  const names = [null, "Crimea", "Donetsk Oblast", "Lugansk", "Kyiv", "Texas"];
  let n = 0;
  for (const country of countries) for (const regionCode of regions) for (const region of names) {
    for (const policy of [front.DEFAULT_POLICY, { blockTor: false, blockUnknown: true }]) {
      assert.equal(edge.isBlockedGeo({ country, regionCode, region }, policy), front.isBlockedGeo({ country, regionCode, region }, policy));
      n++;
    }
  }
  assert.equal(n, 15 * 7 * 6 * 2);
});

test("rate limit: Workers binding when bound, else in-memory window (120/min per IP)", async () => {
  const u = upstream();
  const b = rpc("getBlockHeight");
  let seen = "";
  const env = { RPC_LIMITER: { limit: async ({ key }: { key: string }) => ((seen = key), { success: false }) } };
  assert.equal((await handleRpc(req(b, { ip: "198.51.100.1" }), env, { fetch: u.fetch })).status, 429);
  assert.equal(seen, "198.51.100.1");
  const now = () => 1_000_000;
  for (let i = 0; i < 120; i++) assert.equal((await handleRpc(req(b, { ip: "198.51.100.2" }), {}, { fetch: u.fetch, now })).status, 200);
  assert.equal((await handleRpc(req(b, { ip: "198.51.100.2" }), {}, { fetch: u.fetch, now })).status, 429);
  assert.equal((await handleRpc(req(b, { ip: "198.51.100.3" }), {}, { fetch: u.fetch, now })).status, 200, "other IPs unaffected");
  assert.equal((await handleRpc(req(b, { ip: "198.51.100.2" }), {}, { fetch: u.fetch, now: () => 1_060_001 })).status, 200, "window resets");
});

test("sendTransaction: SDN fee payer or SDN account refused before the upstream; parser matches web3.js", async () => {
  assert.equal(SDN_SOLANA_ADDRESSES.size, 4);
  assert.match(SDN_SOURCE.publishDate ?? "", /2026/);
  for (const v of Object.values(VEC.txs)) {
    const tx = VersionedTransaction.deserialize(Buffer.from(v.tx, "base64"));
    assert.deepEqual(staticKeysOfTx(Buffer.from(v.tx, "base64")), tx.message.staticAccountKeys.map((k) => k.toBase58()));
  }
  for (let i = 0; i < 50; i++) {
    const k = Keypair.generate().publicKey;
    assert.equal(base58Encode(k.toBytes()), k.toBase58());
  }
  const sdn = new PublicKey([...SDN_SOLANA_ADDRESSES.keys()][0]);
  const me = Keypair.generate().publicKey;
  const mk = (payer: PublicKey, to: PublicKey) =>
    Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: me.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: to, lamports: 1 })] }).compileToV0Message()).serialize()).toString("base64");
  const u = upstream();
  const r1 = await handleRpc(req(rpc("sendTransaction", [mk(sdn, me), { encoding: "base64" }])), {}, { fetch: u.fetch });
  assert.equal(r1.status, 403);
  assert.match((await r1.json()).error.message, /fee payer is on the OFAC SDN list/);
  const r2 = await handleRpc(req(rpc("sendTransaction", [mk(me, sdn), { encoding: "base64" }])), {}, { fetch: u.fetch });
  assert.equal(r2.status, 403);
  assert.match((await r2.json()).error.message, /an account is on the OFAC SDN list/);
  assert.equal(u.calls.length, 0);
  assert.equal((await handleRpc(req(rpc("sendTransaction", [mk(me, Keypair.generate().publicKey), { encoding: "base64" }])), {}, { fetch: u.fetch })).status, 200);
});

test("upstream: private secret first, public fallback on 5xx/429/403/network error, 502 when both fail; secret never echoed", async () => {
  const PRIV = "https://rpc.private.example/?api-key=SECRET123";
  const b = rpc("getBlockHeight");
  for (const fail of [() => new Response("x", { status: 500 }), () => new Response("x", { status: 429 }), () => new Response("x", { status: 403 }), () => { throw new Error("net"); }]) {
    const u = upstream((url) => (url === PRIV ? fail() : Response.json({ jsonrpc: "2.0", id: 7, result: 1 })));
    const r = await handleRpc(req(b), { PRIVATE_RPC_URL: PRIV }, { fetch: u.fetch });
    assert.equal(r.status, 200);
    assert.deepEqual(u.calls.map((c) => c.url), [PRIV, PUB]);
  }
  const ok = upstream();
  await handleRpc(req(b), { PRIVATE_RPC_URL: PRIV }, { fetch: ok.fetch });
  assert.deepEqual(ok.calls.map((c) => c.url), [PRIV], "private used when healthy");
  const down = upstream(() => new Response("x", { status: 503 }));
  const r = await handleRpc(req(b), { PRIVATE_RPC_URL: PRIV }, { fetch: down.fetch });
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes("SECRET123"));
  const plain = upstream();
  await handleRpc(req(b), { PRIVATE_RPC_URL: "http://insecure.example" }, { fetch: plain.fetch });
  assert.deepEqual(plain.calls.map((c) => c.url), [PUB], "non-https private URL ignored");
});

test("site Worker routes /rpc to the proxy and geo-gates assets; Pages /rpc function uses the same handler", async () => {
  const worker = (await import("../edge/cloudflare-worker/worker.js")).default;
  const env = { ASSETS: { fetch: async () => new Response("asset") } };
  const r = req(rpc("getAccountInfo", [{}]), {});
  assert.equal((await worker.fetch(r, env)).status, 400, "reached the proxy validation");
  const a = new Request(`${SITE}/`);
  Object.defineProperty(a, "cf", { value: { country: "UA", regionCode: "43" } });
  assert.equal((await worker.fetch(a, env)).status, 451);
  const pages = await import("../edge/cloudflare-pages/functions/rpc.js");
  const r2 = req(rpc("getBalance", []), {});
  assert.equal((await pages.onRequest({ request: r2, env: {} })).status, 403);
});
