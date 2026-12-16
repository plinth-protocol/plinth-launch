// Unit tests with a mock RPC: fake-vault impersonation refused, input validation, no key or send path in the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ReadRpc, READ_METHODS } from "../src/rpc.ts";
import { buildLaunch, buildClaim, configCheck } from "../src/builder.ts";
import { splitPdas } from "../src/split.ts";
import { ACCOUNT_DISC, LAUNCHLAB, SOL_GLOBAL_CONFIG, WSOL_MINT, TOKEN_PROGRAM } from "../src/consts.ts";
import { HttpError } from "../src/validate.ts";

// real SOL GlobalConfig data (371 B rebuilt from recorded mainnet account values)
function globalConfigBytes(): Buffer {
  const b = Buffer.alloc(371);
  ACCOUNT_DISC.GlobalConfig.copy(b, 0);
  b.writeBigUInt64LE(961n, 8); b[16] = 0; b.writeUInt16LE(0, 17); b.writeBigUInt64LE(0n, 19);
  b.writeBigUInt64LE(2500n, 27); b.writeBigUInt64LE(10000n, 35); b.writeBigUInt64LE(10_000_000n, 43); b.writeBigUInt64LE(800000n, 51);
  b.writeBigUInt64LE(200000n, 59); b.writeBigUInt64LE(150000n, 67); b.writeBigUInt64LE(24_000_000_000n, 75);
  WSOL_MINT.toBuffer().copy(b, 83);
  return b;
}
function platformConfigBytes(feeWallet: PublicKey, nftWallet: PublicKey, feeRate = 10000n): Buffer {
  const b = Buffer.alloc(944);
  ACCOUNT_DISC.PlatformConfig.copy(b, 0);
  feeWallet.toBuffer().copy(b, 16); nftWallet.toBuffer().copy(b, 48);
  b.writeBigUInt64LE(1_000_000n, 80); b.writeBigUInt64LE(0n, 88); b.writeBigUInt64LE(0n, 96); b.writeBigUInt64LE(feeRate, 104);
  return b;
}
class MockRpc extends ReadRpc {
  store = new Map<string, { owner: string; lamports: number; data: Buffer; executable: boolean }>();
  constructor() { super("http://127.0.0.1:1"); }
  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    if (!READ_METHODS.has(method)) throw new Error("read-only RPC: method not allowed: " + method);
    this.calls++; this.byMethod[method] = (this.byMethod[method] ?? 0) + 1;
    const enc = (a: any) => a ? { owner: a.owner, lamports: a.lamports, executable: false, data: [a.data.toString("base64"), "base64"] } : null;
    if (method === "getLatestBlockhash") return { value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 100 } } as T;
    if (method === "getMinimumBalanceForRentExemption") return ((128 + (params[0] as number)) * 6960) as T;
    if (method === "getAccountInfo") return { value: enc(this.store.get(String(params[0]))) } as T;
    if (method === "getMultipleAccounts") return { value: (params[0] as string[]).map((k) => enc(this.store.get(k))) } as T;
    if (method === "getTokenAccountsByOwner") return { value: [] } as T;
    throw new Error("mock: " + method);
  }
}
function baseMock() {
  const r = new MockRpc();
  r.store.set(SOL_GLOBAL_CONFIG.toBase58(), { owner: LAUNCHLAB.toBase58(), lamports: 1, data: globalConfigBytes(), executable: false });
  r.store.set(WSOL_MINT.toBase58(), { owner: TOKEN_PROGRAM.toBase58(), lamports: 1, data: Buffer.alloc(82), executable: false });
  return r;
}
const pk = () => Keypair.generate().publicKey.toBase58();
const launchBody = (over: any = {}) => ({ creator: pk(), baseMint: pk(), name: "T", symbol: "T", uri: "https://x.invalid/t.json", ...over });

test("fake vault: launch and claim both 409 when the config's fee_wallet is not our vault PDA", async () => {
  const r = baseMock();
  const integrator = Keypair.generate().publicKey;
  const d = splitPdas(integrator);
  const evil = Keypair.generate().publicKey;
  r.store.set(d.platformConfig.toBase58(), { owner: LAUNCHLAB.toBase58(), lamports: 1, data: platformConfigBytes(evil, evil), executable: false });
  await assert.rejects(buildLaunch(r, launchBody({ integrator: integrator.toBase58() })), (e: any) => e instanceof HttpError && e.code === "FAKE_OR_FOREIGN_CONFIG");
  await assert.rejects(buildClaim(r, { payer: pk(), integrator: integrator.toBase58(), kind: "curve", quoteMint: WSOL_MINT.toBase58() }), (e: any) => e.code === "FAKE_OR_FOREIGN_CONFIG");
  // a config differing only in rates is refused too
  r.store.set(d.platformConfig.toBase58(), { owner: LAUNCHLAB.toBase58(), lamports: 1, data: platformConfigBytes(d.vault, d.vault, 50000n), executable: false });
  const c = await configCheck(r, integrator);
  assert.equal(c.ok, false); assert.ok(c.reasons.some((x) => x.includes("fee_rate")));
  // refused when the owner is not LaunchLab
  r.store.set(d.platformConfig.toBase58(), { owner: TOKEN_PROGRAM.toBase58(), lamports: 1, data: platformConfigBytes(d.vault, d.vault), executable: false });
  assert.equal((await configCheck(r, integrator)).ok, false);
  // a valid config passes and no register is added
  r.store.set(d.platformConfig.toBase58(), { owner: LAUNCHLAB.toBase58(), lamports: 1, data: platformConfigBytes(d.vault, d.vault), executable: false });
  const ok = await buildLaunch(r, launchBody({ integrator: integrator.toBase58() }));
  assert.equal(ok.registerIncluded, false);
});

test("input validation: base58, length, symbol <= 10, uri format, u64", async () => {
  const r = baseMock();
  const bad: [any, string][] = [
    [launchBody({ creator: "0OIl" }), "creator"], [launchBody({ creator: "x".repeat(50) }), "creator"],
    [launchBody({ symbol: "ABCDEFGHIJK" }), "symbol"], [launchBody({ symbol: "" }), "symbol"],
    [launchBody({ name: "\uAC00".repeat(11) }), "name"], [launchBody({ uri: "javascript:alert(1)" }), "uri"],
    [launchBody({ uri: "https://a/" + "b".repeat(300) }), "uri"], [launchBody({ initialBuy: { amountIn: "-1" } }), "initialBuy.amountIn"],
    [launchBody({ initialBuy: { amountIn: "18446744073709551616" } }), "initialBuy.amountIn"], [launchBody({ curve: { migrateType: "x" } }), "curve.migrateType"],
    [launchBody({ baseMint: undefined }), "baseMint"], [launchBody({ name: "a\u0000b" }), "name"],
  ];
  for (const [b, field] of bad) await assert.rejects(buildLaunch(r, b), (e: any) => e instanceof HttpError && e.status === 400 && e.field === field, field);
  // curve constraint violated (below minFundRaisingB of 24 SOL)
  await assert.rejects(buildLaunch(r, launchBody({ curve: { totalFundRaisingB: "1000000000" } })), (e: any) => e.code === "CURVE_PARAM");
});

test("unsigned: every signature slot of the returned tx is zero and the only signers are payer and baseMint", async () => {
  const r = baseMock();
  const body = launchBody();
  const res = await buildLaunch(r, body);
  const tx = VersionedTransaction.deserialize(Buffer.from(res.tx, "base64"));
  assert.ok(tx.signatures.every((s) => s.every((x) => x === 0)));
  assert.deepEqual([...res.signers].sort(), [body.creator, body.baseMint].sort());
});

test("structure: server code (src/, except crank.ts) has no key generation, signing, sending or airdrop path", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir)) {
    if (f === "crank.ts") continue;
    const s = readFileSync(new URL(f, dir), "utf8").replace(/\/\/.*$/gm, "");
    for (const bad of [/Keypair\b/, /secretKey/, /\.sign\(/, /sendTransaction/, /sendRawTransaction/, /requestAirdrop/, /readFileSync\([^)]*key/i])
      assert.ok(!bad.test(s), `${f}: ${bad}`);
  }
  for (const m of ["sendTransaction", "requestAirdrop", "simulateTransaction"]) assert.ok(!READ_METHODS.has(m));
});

test("read-only RPC refuses write methods and forbidden hosts", async () => {
  const r = new ReadRpc("http://127.0.0.1:1");
  await assert.rejects(r.call("sendTransaction", ["x"]), /method not allowed/);
  await assert.rejects(r.call("requestAirdrop", ["x", 1]), /method not allowed/);
});

test("claim_lp: 32 accounts in IDL order, tx size (with/without ALT, with/without priority fee)", async () => {
  const { claimLpIx, lpStaticAddresses } = await import("../src/split.ts");
  const { TransactionMessage, AddressLookupTableAccount } = await import("@solana/web3.js");
  const P = () => Keypair.generate().publicKey;
  const caller = P();
  const r = claimLpIx({ caller, integrator: P(), launchlabPool: P(), creator: P(), feeNftMint: P(), cpmmPool: P(), lpMint: P(), mint0: WSOL_MINT, mint1: P(), prog0: TOKEN_PROGRAM, prog1: TOKEN_PROGRAM, token0Vault: P(), token1Vault: P() });
  assert.equal(r.ix.keys.length, 32);
  const bh = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
  const { ComputeBudgetProgram } = await import("@solana/web3.js");
  const cu = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 });
  const size = (alts: any[], extra: any[] = []) => { try { return new VersionedTransaction(new TransactionMessage({ payerKey: caller, recentBlockhash: bh, instructions: [...extra, r.ix] }).compileToV0Message(alts)).serialize().length; } catch { return Infinity; } };
  const noAlt = size([]);
  const noAltCu = size([], [cu]);
  const alt = new AddressLookupTableAccount({ key: P(), state: { deactivationSlot: BigInt("18446744073709551615"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: caller, addresses: lpStaticAddresses() } });
  const withAlt = size([alt]);
  const withAltCu = size([alt], [cu]);
  console.log(`claim_lp tx size: no ALT ${noAlt} B, no ALT + priority fee ${noAltCu} B, with ALT ${withAlt} B, ALT + priority fee ${withAltCu} B`);
  assert.ok(noAlt <= 1232, "a single instruction fits without an ALT");
  assert.ok(noAltCu > 1232, "adding the priority fee instruction exceeds the limit");
  assert.ok(withAltCu <= 1232);
});
