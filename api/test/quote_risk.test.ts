// Quote mint risk classification (Token-2022 extensions) unit tests + /v1/launch and /v1/claim refusals (mock RPC).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { classifyMint, TOKEN22, TOKENKEG } from "../src/quote_risk.ts";
import { ReadRpc, READ_METHODS } from "../src/rpc.ts";
import { buildLaunch, buildClaim } from "../src/builder.ts";
import { ll } from "../src/launchlab.ts";
import { ACCOUNT_DISC, LAUNCHLAB } from "../src/consts.ts";
import { splitPdas } from "../src/split.ts";

const pk = () => Keypair.generate().publicKey;
function baseMint(freeze = false): Buffer {
  const b = Buffer.alloc(82);
  b.writeUInt32LE(1, 0); pk().toBuffer().copy(b, 4); b[44] = 6; b[45] = 1;
  if (freeze) { b.writeUInt32LE(1, 46); pk().toBuffer().copy(b, 50); }
  return b;
}
function t22(exts: [number, Buffer][], freeze = false): Buffer {
  const head = Buffer.alloc(166); baseMint(freeze).copy(head, 0); head[165] = 1;
  const parts = exts.map(([t, v]) => { const h = Buffer.alloc(4); h.writeUInt16LE(t, 0); h.writeUInt16LE(v.length, 2); return Buffer.concat([h, v]); });
  return Buffer.concat([head, ...parts]);
}
const acc = (owner: string, data: Buffer) => ({ owner, lamports: 1, data, executable: false });
const feeCfg = (olderBps: number, newerBps: number, auth = true) => { const v = Buffer.alloc(108); if (auth) pk().toBuffer().copy(v, 0); v.writeUInt16LE(olderBps, 88); v.writeUInt16LE(newerBps, 106); return v; };
const hook = (prog: boolean) => { const v = Buffer.alloc(64); pk().toBuffer().copy(v, 0); if (prog) pk().toBuffer().copy(v, 32); return v; };
const pausable = (paused: boolean) => { const v = Buffer.alloc(33); pk().toBuffer().copy(v, 0); v[32] = paused ? 1 : 0; return v; };

test("classify: Tokenkeg is ok, warn with a freeze authority", () => {
  assert.equal(classifyMint(acc(TOKENKEG, baseMint())).level, "ok");
  const f = classifyMint(acc(TOKENKEG, baseMint(true)));
  assert.equal(f.level, "warn"); assert.ok(f.warn[0].startsWith("FREEZE_AUTHORITY")); assert.equal(f.ataSize, 165);
});

test("classify: Token-2022 block/warn per extension and ATA/vault sizes", () => {
  const meta = classifyMint(acc(TOKEN22, t22([[18, Buffer.alloc(64)], [19, Buffer.alloc(80)]])));
  assert.equal(meta.level, "warn"); assert.ok(meta.warn.some((w) => w.startsWith("RECIPIENT_MEMO_TRANSFER"))); assert.equal(meta.ataSize, 170); assert.equal(meta.vaultSize, 165);
  assert.equal(classifyMint(acc(TOKEN22, t22([[1, feeCfg(100, 100)]]))).level, "block");
  const fee0 = classifyMint(acc(TOKEN22, t22([[1, feeCfg(0, 0)]])));
  assert.equal(fee0.level, "warn"); assert.ok(fee0.warn.some((w) => w.startsWith("TRANSFER_FEE_AUTHORITY"))); assert.equal(fee0.ataSize, 182);
  assert.ok(classifyMint(acc(TOKEN22, t22([[9, Buffer.alloc(0)]]))).block[0].startsWith("NON_TRANSFERABLE"));
  assert.ok(classifyMint(acc(TOKEN22, t22([[14, hook(true)]]))).block[0].startsWith("TRANSFER_HOOK:"));
  const hookAuth = classifyMint(acc(TOKEN22, t22([[14, hook(false)], [18, Buffer.alloc(64)]])));
  assert.equal(hookAuth.level, "block"); assert.ok(hookAuth.warn.some((w) => w.startsWith("TRANSFER_HOOK_AUTHORITY"))); assert.ok(hookAuth.block[0].startsWith("CPMM_UNSUPPORTED"));
  assert.ok(classifyMint(acc(TOKEN22, t22([[6, Buffer.from([2])]]))).block[0].startsWith("DEFAULT_FROZEN"));
  assert.ok(classifyMint(acc(TOKEN22, t22([[26, pausable(true)]]))).block[0].startsWith("PAUSED"));
  const pz = classifyMint(acc(TOKEN22, t22([[26, pausable(false)]]))); assert.equal(pz.level, "block"); assert.ok(pz.warn.some((w) => w.startsWith("PAUSABLE")));
  assert.ok(classifyMint(acc(TOKEN22, t22([[28, Buffer.alloc(32)]]))).block[0].startsWith("UNKNOWN_EXTENSION"));
  // xStocks-like: Pausable + TransferHook (authority only) -> ATA 179 B, vault 175 B ([measured] local 175)
  const xs = classifyMint(acc(TOKEN22, t22([[12, pk().toBuffer()], [26, pausable(false)], [14, hook(false)], [6, Buffer.from([1])], [18, Buffer.alloc(64)]], true)));
  assert.equal(xs.level, "block"); assert.ok(xs.block.some((b) => b.startsWith("CPMM_UNSUPPORTED"))); assert.equal(xs.ataSize, 179); assert.equal(xs.vaultSize, 175);
  assert.ok(xs.warn.some((w) => w.startsWith("PERMANENT_DELEGATE")));
  assert.equal(classifyMint(null).level, "block");
});

class MockRpc extends ReadRpc {
  store = new Map<string, { owner: string; lamports: number; data: Buffer; executable: boolean }>();
  constructor() { super("http://127.0.0.1:1"); }
  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    if (!READ_METHODS.has(method)) throw new Error("read-only RPC: method not allowed: " + method);
    const enc = (a: any) => a ? { owner: a.owner, lamports: a.lamports, executable: false, data: [a.data.toString("base64"), "base64"] } : null;
    if (method === "getLatestBlockhash") return { value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 100 } } as T;
    if (method === "getMinimumBalanceForRentExemption") return ((128 + (params[0] as number)) * 6960) as T;
    if (method === "getAccountInfo") return { value: enc(this.store.get(String(params[0]))) } as T;
    if (method === "getMultipleAccounts") return { value: (params[0] as string[]).map((k) => enc(this.store.get(k))) } as T;
    throw new Error("mock: " + method);
  }
}
function gcBytes(quote: PublicKey): Buffer {
  const b = Buffer.alloc(371); ACCOUNT_DISC.GlobalConfig.copy(b, 0);
  b.writeBigUInt64LE(2500n, 27); b.writeBigUInt64LE(10_000_000n, 43); b.writeBigUInt64LE(800000n, 51); b.writeBigUInt64LE(200000n, 59); b.writeBigUInt64LE(150000n, 67); b.writeBigUInt64LE(1n, 75);
  quote.toBuffer().copy(b, 83); return b;
}

test("launch/claim refusal: a transfer-hook quote gets /v1/launch 409 UNSUPPORTED_QUOTE, /v1/claim 409 QUOTE_UNCLAIMABLE", async () => {
  const r = new MockRpc();
  const q = pk();
  r.store.set(ll.globalConfig(q, 0, 0).toBase58(), acc(LAUNCHLAB.toBase58(), gcBytes(q)));
  r.store.set(q.toBase58(), acc(TOKEN22, t22([[14, hook(true)]])));
  await assert.rejects(buildLaunch(r, { creator: pk().toBase58(), baseMint: pk().toBase58(), name: "T", symbol: "T", uri: "https://x.invalid/t.json", quoteMint: q.toBase58(), curve: { totalFundRaisingB: "100000000000" } }),
    (e: any) => e.status === 409 && e.code === "UNSUPPORTED_QUOTE");
  const integrator = pk(); const d = splitPdas(integrator);
  const cfg = Buffer.alloc(944); ACCOUNT_DISC.PlatformConfig.copy(cfg, 0); d.vault.toBuffer().copy(cfg, 16); d.vault.toBuffer().copy(cfg, 48);
  cfg.writeBigUInt64LE(1_000_000n, 80); cfg.writeBigUInt64LE(10000n, 104);
  r.store.set(d.platformConfig.toBase58(), acc(LAUNCHLAB.toBase58(), cfg));
  await assert.rejects(buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "curve", quoteMint: q.toBase58() }), (e: any) => e.status === 409 && e.code === "QUOTE_UNCLAIMABLE");
  // xStocks-like (Pausable, TransferHook authority, ...) cannot graduate: launch 409; claims stay allowed (so fees already accrued are not locked)
  const q2 = pk();
  r.store.set(ll.globalConfig(q2, 0, 0).toBase58(), acc(LAUNCHLAB.toBase58(), gcBytes(q2)));
  r.store.set(q2.toBase58(), acc(TOKEN22, t22([[26, pausable(false)], [14, hook(false)]], true)));
  await assert.rejects(buildLaunch(r, { creator: pk().toBase58(), baseMint: pk().toBase58(), name: "T", symbol: "T", uri: "https://x.invalid/t.json", quoteMint: q2.toBase58(), curve: { totalFundRaisingB: "100000000000" } }), (e: any) => e.code === "UNSUPPORTED_QUOTE" && /CPMM_UNSUPPORTED/.test(e.message));
  const cl = await buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "curve", quoteMint: q2.toBase58() });
  assert.ok(cl.warnings.some((w: string) => w.includes("PAUSABLE")));
  // metadata-only (the group of 217 tokens) can launch + incoming-memo warning, vault rent 165 B
  const q3 = pk();
  r.store.set(ll.globalConfig(q3, 0, 0).toBase58(), acc(LAUNCHLAB.toBase58(), gcBytes(q3)));
  r.store.set(q3.toBase58(), acc(TOKEN22, t22([[18, Buffer.alloc(64)], [19, Buffer.alloc(80)]])));
  const ok = await buildLaunch(r, { creator: pk().toBase58(), baseMint: pk().toBase58(), name: "T", symbol: "T", uri: "https://x.invalid/t.json", quoteMint: q3.toBase58(), curve: { totalFundRaisingB: "100000000000" } });
  assert.ok(ok.warnings.some((w: string) => w.includes("RECIPIENT_MEMO_TRANSFER")));
  assert.equal(ok.cost.lamports.rent.quoteVault, (128 + 165) * 6960);
});
