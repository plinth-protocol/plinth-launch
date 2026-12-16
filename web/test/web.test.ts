// Run: node --test test/  (Node 24 strips TypeScript types natively)
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRef, buildRefLink, isValidSolAddress, base58Decode } from "../src/ref.ts";
import { isBlockedCountry, selfDeclarationOk, US_AND_TERRITORIES } from "../src/geo.ts";
import { toAtomic } from "../src/units.ts";
import * as edge from "../edge/geo_rules.mjs";

const GOOD = "So11111111111111111111111111111111111111112";
const GOOD2 = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

test("base58 decode matches known vectors", () => {
  assert.equal(base58Decode(GOOD)!.length, 32);
  assert.deepEqual(base58Decode("11111111111111111111111111111111"), new Uint8Array(32));
  assert.equal(base58Decode("0abc"), null);
  assert.deepEqual(Array.from(base58Decode("2")!), [1]);
  assert.deepEqual(Array.from(base58Decode("5Q")!), [255]); // 4*58+23
  assert.deepEqual(Array.from(base58Decode("21")!), [58]);
});

test("address validation", () => {
  assert.ok(isValidSolAddress(GOOD));
  assert.ok(isValidSolAddress(GOOD2));
  // addresses whose base58 starts with '1' (leading zero byte) must stay valid
  assert.ok(isValidSolAddress("1nc1nerator11111111111111111111111111111111"), "incinerator");
  assert.equal(base58Decode("1nc1nerator11111111111111111111111111111111")!.length, 32);
  assert.ok(!isValidSolAddress("11111111111111111111111111111111"), "all-zero key");
  assert.ok(!isValidSolAddress(GOOD + "1"), "33 bytes");
  assert.ok(!isValidSolAddress(GOOD.slice(0, 40)), "too short");
  assert.ok(!isValidSolAddress("O" + GOOD.slice(1)), "non-base58 O");
  assert.ok(!isValidSolAddress("l" + GOOD.slice(1)), "non-base58 l");
  assert.ok(!isValidSolAddress(42 as unknown));
  assert.ok(!isValidSolAddress("0x" + "ab".repeat(20)), "EVM address");
});

test("?ref parsing", () => {
  assert.deepEqual(parseRef(""), { kind: "direct" });
  assert.deepEqual(parseRef("?foo=1"), { kind: "direct" });
  assert.deepEqual(parseRef(`?ref=${GOOD2}`), { kind: "integrator", integrator: GOOD2 });
  assert.deepEqual(parseRef(`?utm=x&ref=${GOOD2}`), { kind: "integrator", integrator: GOOD2 });
  for (const bad of ["?ref=", "?ref=abc", `?ref=${GOOD2}x`, "?ref=0xdeadbeef", `?ref=%20${GOOD2}`, `?ref=${GOOD2}&ref=${GOOD}`, "?ref=11111111111111111111111111111111", "?ref=<script>"]) {
    const r = parseRef(bad);
    assert.equal(r.kind, "invalid", bad);
  }
});

test("referral link builder", () => {
  const l = buildRefLink("https://launch.example/app/?ref=old#x", GOOD2);
  assert.equal(l, `https://launch.example/app/?ref=${GOOD2}`);
  assert.deepEqual(parseRef(new URL(l).search), { kind: "integrator", integrator: GOOD2 });
  assert.throws(() => buildRefLink("https://a/", "nope"));
});

test("US gate", () => {
  for (const c of ["US", "us", " US ", "PR", "GU", "VI", "AS", "MP", "UM", "T1"]) assert.ok(isBlockedCountry(c), c);
  for (const c of ["KR", "GB", "DE", "SG", "CA", "MX", "JP"]) assert.ok(!isBlockedCountry(c), c);
  assert.equal(isBlockedCountry(null), false);
  assert.equal(isBlockedCountry("XX"), false);
  assert.equal(isBlockedCountry("XX", { blockTor: true, blockUnknown: true }), true);
  assert.equal(isBlockedCountry("T1", { blockTor: false, blockUnknown: false }), false);
  assert.ok(selfDeclarationOk(true, true));
  assert.ok(!selfDeclarationOk(true, false));
  assert.ok(!selfDeclarationOk(false, true));
});

test("edge rules mirror front rules", () => {
  assert.deepEqual(edge.US_AND_TERRITORIES, [...US_AND_TERRITORIES]);
  for (const c of ["US", "PR", "KR", "T1", "XX", "", "gb", "um"]) assert.equal(edge.isBlockedCountry(c), isBlockedCountry(c), c);
});

test("edge handlers block US and pass others", async () => {
  const { onRequest } = await import("../edge/cloudflare-pages/functions/_middleware.js");
  const mk = (country: string) => ({ request: new Request("https://x/", { headers: {} }), next: async () => new Response("ok") }) as any;
  const us = mk("US");
  Object.defineProperty(us.request, "cf", { value: { country: "US" } });
  assert.equal((await onRequest(us)).status, 451);
  const kr = mk("KR");
  Object.defineProperty(kr.request, "cf", { value: { country: "KR" } });
  const res = await onRequest(kr);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");

  const netlify = (await import("../edge/netlify/netlify/edge-functions/us-block.js")).default;
  assert.equal((await netlify(new Request("https://x/"), { geo: { country: { code: "PR" } }, next: async () => new Response("ok") })).status, 451);
  assert.equal((await netlify(new Request("https://x/"), { geo: { country: { code: "SG" } }, next: async () => new Response("ok") })).status, 200);

  const worker = (await import("../edge/cloudflare-worker/worker.js")).default;
  const env = { ASSETS: { fetch: async () => new Response("asset") } };
  const r1 = new Request("https://x/");
  Object.defineProperty(r1, "cf", { value: { country: "US" } });
  assert.equal((await worker.fetch(r1, env)).status, 451);
  const r2 = new Request("https://x/");
  Object.defineProperty(r2, "cf", { value: { country: "DE" } });
  assert.equal(await (await worker.fetch(r2, env)).text(), "asset");
});

test("decimal to atomic units, exact", () => {
  assert.equal(toAtomic("1", 9), "1000000000");
  assert.equal(toAtomic("0.5", 9), "500000000");
  assert.equal(toAtomic("0.000000001", 9), "1");
  assert.equal(toAtomic("12.34", 6), "12340000");
  assert.equal(toAtomic("0", 6), "0");
  assert.throws(() => toAtomic("0.0000001", 6), /decimal places/);
  assert.throws(() => toAtomic("-1", 6));
  assert.throws(() => toAtomic("1e3", 6));
  assert.throws(() => toAtomic("99999999999999999999", 6), /u64/);
});

test("base58 decoder agrees with @solana/web3.js on 500 random keys", async () => {
  const { Keypair } = await import("@solana/web3.js");
  for (let i = 0; i < 500; i++) {
    const pk = Keypair.generate().publicKey;
    const s = pk.toBase58();
    assert.ok(isValidSolAddress(s), s);
    assert.deepEqual(Array.from(base58Decode(s)!), Array.from(pk.toBytes()));
  }
});

test("v1.0.2 referral link base: config siteUrl wins, else current origin+path; query/hash dropped", async () => {
  const { refLinkBase } = await import("../src/ref.ts");
  const W = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  assert.equal(buildRefLink(refLinkBase("https://plinth.example", "http://127.0.0.1:8940/?ref=x#a"), W), `https://plinth.example/?ref=${W}`);
  assert.equal(buildRefLink(refLinkBase("https://plinth.example/app/?utm=1#z", "http://h/"), W), `https://plinth.example/app/?ref=${W}`);
  assert.equal(buildRefLink(refLinkBase(null, "https://site.example/?ref=old#x"), W), `https://site.example/?ref=${W}`);
  for (const bad of ["", "   ", "javascript:alert(1)", "ftp://x/", "https://u:p@evil.example/", "not a url", 42]) {
    assert.equal(refLinkBase(bad, "https://site.example/launch/?q=1"), "https://site.example/launch/", String(bad));
  }
});

test("v1.0.2 trust block facts match the SDK constants and the frozen binary hash", async () => {
  const { TRUST, explorerAddress, explorerTx } = await import("../src/trust.ts");
  const sdk = await import("@plinth-protocol/launch");
  const fs = await import("node:fs");
  assert.equal(TRUST.programId, "EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ");
  assert.equal(TRUST.programId, sdk.PLINTH_SPLIT_PROGRAM_ID);
  assert.equal(TRUST.treasury, sdk.PLINTH_TREASURY);
  assert.equal(TRUST.upgradeAuthority, "none");
  const readme = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes(TRUST.soSha256), "the repository README states the same binary hash");
  assert.ok(isValidSolAddress(TRUST.programId!) && base58Decode(TRUST.burnTx)!.length === 64);
  assert.equal(explorerTx(TRUST.burnTx), `https://explorer.solana.com/tx/${TRUST.burnTx}`);
  assert.equal(explorerAddress("x"), "https://explorer.solana.com/address/x");
});

test("v1.0.4 public config: rpcUrl is the same-origin edge proxy, apiBaseUrl/siteUrl are the hosted addresses", async () => {
  const fs = await import("node:fs");
  const cfg = JSON.parse(fs.readFileSync(new URL("../public/config.json", import.meta.url), "utf8"));
  assert.equal(cfg.rpcUrl, "/rpc");
  assert.equal(cfg.chain, "solana:mainnet");
  assert.equal(cfg.apiBaseUrl, "https://plinth-launch.atlas-edge.workers.dev/api");
  assert.equal(cfg.siteUrl, "https://plinth-launch.atlas-edge.workers.dev/");
  assert.equal(cfg.programId, null);
  assert.equal(cfg.treasury, null);
  const { refLinkBase, buildRefLink } = await import("../src/ref.ts");
  const W = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  assert.equal(buildRefLink(refLinkBase(cfg.siteUrl, "https://other.example/x?ref=y"), W), `https://plinth-launch.atlas-edge.workers.dev/?ref=${W}`);
  assert.equal(new URL(cfg.rpcUrl, "https://plinth.example/").toString(), "https://plinth.example/rpc");
});
