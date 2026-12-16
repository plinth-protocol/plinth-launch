// v1.2: plinth_split v0.2 settlement tx construction tests (mock RPC): owed pairs, Memo tail, withheld, withdraw-owed, owed lookup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ReadRpc, READ_METHODS } from "../src/rpc.ts";
import { buildClaim, buildWithdrawOwed, owedOf, health } from "../src/builder.ts";
import { ll, ata } from "../src/launchlab.ts";
import { ACCOUNT_DISC, LAUNCHLAB, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, MEMO_PROGRAM, WSOL_MINT, plinthTreasury, splitProgramId, splitIdl } from "../src/consts.ts";
import { splitPdas, lpAltAddresses, lpStaticAddresses } from "../src/split.ts";
import { owedAuthority, owedAta, owedMetas, recipientStatus } from "../src/owed.ts";

const pk = () => Keypair.generate().publicKey;
const TK = TOKEN_PROGRAM.toBase58(), T22 = TOKEN_2022_PROGRAM.toBase58();
const acc = (owner: string, data: Buffer) => ({ owner, lamports: 1, data, executable: false });
function mintBytes(t22: boolean, exts: [number, Buffer][] = []): Buffer {
  const b = Buffer.alloc(t22 ? 166 : 82); b.writeUInt32LE(1, 0); pk().toBuffer().copy(b, 4); b[44] = 6; b[45] = 1;
  if (!t22) return b;
  b[165] = 1;
  return Buffer.concat([b, ...exts.map(([t, v]) => { const h = Buffer.alloc(4); h.writeUInt16LE(t, 0); h.writeUInt16LE(v.length, 2); return Buffer.concat([h, v]); })]);
}
function tokenAcc(mint: PublicKey, owner: PublicKey, amount: bigint, o: { state?: number; t22?: boolean; memo?: boolean; withheld?: bigint } = {}): Buffer {
  const b = Buffer.alloc(165); mint.toBuffer().copy(b, 0); owner.toBuffer().copy(b, 32); b.writeBigUInt64LE(amount, 64); b[108] = o.state ?? 1;
  if (!o.t22) return b;
  const ext: Buffer[] = [Buffer.from([2])];
  const tlv = (t: number, v: Buffer) => { const h = Buffer.alloc(4); h.writeUInt16LE(t, 0); h.writeUInt16LE(v.length, 2); return Buffer.concat([h, v]); };
  if (o.withheld !== undefined) { const v = Buffer.alloc(8); v.writeBigUInt64LE(o.withheld); ext.push(tlv(2, v)); }
  ext.push(tlv(7, Buffer.alloc(0)));
  if (o.memo) ext.push(tlv(8, Buffer.from([1])));
  return Buffer.concat([b, ...ext]);
}
class MockRpc extends ReadRpc {
  store = new Map<string, { owner: string; lamports: number; data: Buffer; executable: boolean }>();
  largest: string[] = [];
  constructor() { super("http://127.0.0.1:1"); }
  async call<T = any>(method: string, params: unknown[]): Promise<T> {
    if (!READ_METHODS.has(method)) throw new Error("read-only RPC: method not allowed: " + method);
    const enc = (a: any) => a ? { owner: a.owner, lamports: a.lamports, executable: false, data: [a.data.toString("base64"), "base64"] } : null;
    if (method === "getLatestBlockhash") return { value: { blockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi", lastValidBlockHeight: 100 } } as T;
    if (method === "getMinimumBalanceForRentExemption") return ((128 + (params[0] as number)) * 6960) as T;
    if (method === "getAccountInfo") return { value: enc(this.store.get(String(params[0]))) } as T;
    if (method === "getMultipleAccounts") return { value: (params[0] as string[]).map((k) => enc(this.store.get(k))) } as T;
    if (method === "getTokenLargestAccounts") return { value: this.largest.map((address) => ({ address, amount: "1" })) } as T;
    throw new Error("mock: " + method);
  }
}
function registered(r: MockRpc, integrator: PublicKey) {
  const d = splitPdas(integrator);
  const cfg = Buffer.alloc(944); ACCOUNT_DISC.PlatformConfig.copy(cfg, 0); d.vault.toBuffer().copy(cfg, 16); d.vault.toBuffer().copy(cfg, 48);
  cfg.writeBigUInt64LE(1_000_000n, 80); cfg.writeBigUInt64LE(10000n, 104);
  r.store.set(d.platformConfig.toBase58(), acc(LAUNCHLAB.toBase58(), cfg));
  return d;
}
function decode(b64: string) {
  const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
  const msg = tx.message; const keys = msg.staticAccountKeys;
  return {
    tx, size: Buffer.from(b64, "base64").length,
    ixs: msg.compiledInstructions.map((ix) => ({ program: keys[ix.programIdIndex].toBase58(), data: Buffer.from(ix.data), accounts: ix.accountKeyIndexes.map((i) => ({ key: keys[i]?.toBase58(), w: msg.isAccountWritable(i), s: msg.isAccountSigner(i) })) })),
  };
}
const PID = () => splitProgramId().toBase58();

test("reads the v1.0 IDL (health splitIdlVersion 1.0.0, 5 instructions, address = IDL)", () => {
  const h = health("http://127.0.0.1:1");
  assert.equal(h.splitIdlVersion, "1.0.0"); assert.equal(splitProgramId().toBase58(), splitIdl().idl.program_id); assert.equal(plinthTreasury().toBase58(), String(splitIdl().idl.constants.PLINTH_TREASURY)); assert.equal(h.version, "1.2.0");
  assert.deepEqual(splitIdl().idl.instructions.map((x) => x.discriminator), [0, 1, 2, 3, 4]);
});

test("claim curve: always 2 owed pairs in the tail (no Memo for Tokenkeg), a frozen recipient account is marked owed with rent", async () => {
  const r = new MockRpc(); const integrator = pk(); const d = registered(r, integrator); const T = plinthTreasury();
  const q = pk(); r.store.set(q.toBase58(), acc(TK, mintBytes(false)));
  r.store.set(ll.platformFeeVault(d.platformConfig, q).toBase58(), acc(TK, tokenAcc(q, ll.platformFeeVaultAuth(), 1_000_000n)));
  r.store.set(ata(integrator, q, TOKEN_PROGRAM).toBase58(), acc(TK, tokenAcc(q, integrator, 0n, { state: 2 }))); // frozen
  const out: any = await buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "curve", quoteMint: q.toBase58() });
  const x = decode(out.tx); const ix = x.ixs.find((i) => i.program === PID())!;
  assert.equal(ix.accounts.length, 15 + 4); assert.deepEqual([...ix.data], [1]);
  const tail = ix.accounts.slice(15);
  assert.deepEqual(tail.map((a) => a.key), [owedAuthority(integrator, q).toBase58(), owedAta(integrator, q, TOKEN_PROGRAM).toBase58(), owedAuthority(T, q).toBase58(), owedAta(T, q, TOKEN_PROGRAM).toBase58()]);
  assert.deepEqual(tail.map((a) => a.w), [false, true, false, true]); assert.ok(tail.every((a) => !a.s));
  assert.equal(out.recipients[0].status, "owed"); assert.equal(out.recipients[0].reason, "FROZEN"); assert.equal(out.recipients[1].status, "missing");
  assert.ok(out.cost.lamports.rent["owed:" + owedAta(integrator, q, TOKEN_PROGRAM).toBase58()] > 0);
  assert.ok(out.warnings.some((w: string) => w.includes("owed account")));
  assert.equal(out.txs.length, 1); assert.equal(out.txs[0].purpose, "claim"); assert.equal(out.unclaimed, "1000000");
});

test("claim curve: Memo at the end of the tail for a Token-2022 quote, 1 owed pair for a direct launch", async () => {
  const r = new MockRpc(); const T = plinthTreasury(); registered(r, T);
  const q = pk(); r.store.set(q.toBase58(), acc(T22, mintBytes(true, [[18, Buffer.alloc(64)]])));
  r.store.set(ata(T, q, TOKEN_2022_PROGRAM).toBase58(), acc(T22, tokenAcc(q, T, 5n, { t22: true, memo: true })));
  const out: any = await buildClaim(r, { payer: pk().toBase58(), integrator: T.toBase58(), kind: "curve", quoteMint: q.toBase58() });
  const ix = decode(out.tx).ixs.find((i) => i.program === PID())!;
  assert.equal(ix.accounts.length, 15 + 2 + 1);
  assert.equal(ix.accounts[17].key, MEMO_PROGRAM.toBase58()); assert.equal(ix.accounts[17].w, false);
  assert.equal(out.recipients[0].status, "memo"); assert.ok(out.warnings.some((w: string) => w.includes("requires incoming transfer memos")));
});

test("claim withheld: Harvest [26,4] (sources by withheld amount, largest first) + instruction 3 (14 fixed + 3 owed pairs + Memo), expected split", async () => {
  const r = new MockRpc(); const integrator = pk(); const d = registered(r, integrator); const T = plinthTreasury();
  const mint = pk(); const creator = pk();
  const fee = Buffer.alloc(108); d.vault.toBuffer().copy(fee, 32); fee.writeBigUInt64LE(1000n, 64); fee.writeUInt16LE(100, 106);
  r.store.set(mint.toBase58(), acc(T22, mintBytes(true, [[1, fee], [18, Buffer.alloc(64)]])));
  const pool = ll.pool(mint, WSOL_MINT);
  const ps = Buffer.alloc(429); ACCOUNT_DISC.PoolState.copy(ps, 0); d.platformConfig.toBuffer().copy(ps, 173); mint.toBuffer().copy(ps, 205); WSOL_MINT.toBuffer().copy(ps, 237); creator.toBuffer().copy(ps, 333);
  r.store.set(pool.toBase58(), acc(LAUNCHLAB.toBase58(), ps));
  const s1 = pk(), s2 = pk(), s3 = pk();
  r.store.set(s1.toBase58(), acc(T22, tokenAcc(mint, pk(), 9n, { t22: true, withheld: 50n })));
  r.store.set(s2.toBase58(), acc(T22, tokenAcc(mint, pk(), 9n, { t22: true, withheld: 700n })));
  r.store.set(s3.toBase58(), acc(T22, tokenAcc(mint, pk(), 9n, { t22: true, withheld: 0n })));
  r.store.set(ll.poolVault(pool, mint).toBase58(), acc(T22, tokenAcc(mint, ll.authority(), 9n, { t22: true, withheld: 250n })));
  r.largest = [s1.toBase58(), s3.toBase58()];
  const out: any = await buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "withheld", mint: mint.toBase58(), sources: [s2.toBase58()] });
  const x = decode(out.tx);
  const hv = x.ixs.find((i) => i.program === T22)!;
  assert.deepEqual([...hv.data], [26, 4]);
  assert.deepEqual(hv.accounts.map((a) => a.key), [mint.toBase58(), s2.toBase58(), ll.poolVault(pool, mint).toBase58(), s1.toBase58()]);
  assert.ok(hv.accounts.every((a) => a.w));
  const ix = x.ixs.find((i) => i.program === PID())!;
  assert.deepEqual([...ix.data], [3]); assert.equal(ix.accounts.length, 14 + 6 + 1);
  assert.equal(ix.accounts[3].key, pool.toBase58()); assert.equal(ix.accounts[4].key, creator.toBase58());
  assert.deepEqual(ix.accounts.slice(14, 20).map((a) => a.key), [owedAuthority(creator, mint), owedAta(creator, mint, TOKEN_2022_PROGRAM), owedAuthority(integrator, mint), owedAta(integrator, mint, TOKEN_2022_PROGRAM), owedAuthority(T, mint), owedAta(T, mint, TOKEN_2022_PROGRAM)].map(String));
  assert.equal(ix.accounts[20].key, MEMO_PROGRAM.toBase58());
  // d = mint 1000 + sources 700+250+50 = 2000 -> creator 1000, the remaining 1000 -> 750/250
  assert.deepEqual(out.expected, { withheldInMint: "1000", harvestable: "1000", sourcesUsed: 3, sourcesWithWithheld: 3, d: "2000", creator: "1000", integrator: "750", plinth: "250" });
  // refused: Tokenkeg mint, someone else's withheld authority
  const tk = pk(); r.store.set(tk.toBase58(), acc(TK, mintBytes(false)));
  await assert.rejects(buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "withheld", mint: tk.toBase58() }), (e: any) => e.status === 409 && e.code === "NOT_TOKEN_2022");
  const other = pk(); const fee2 = Buffer.from(fee); pk().toBuffer().copy(fee2, 32);
  r.store.set(other.toBase58(), acc(T22, mintBytes(true, [[1, fee2]])));
  await assert.rejects(buildClaim(r, { payer: pk().toBase58(), integrator: integrator.toBase58(), kind: "withheld", mint: other.toBase58() }), (e: any) => e.code === "NOT_OUR_FEE_MINT");
});

test("withdraw-owed: 404 without owed, destination ATA created if missing + instruction 4 (+T22 Memo), frozen destination 409", async () => {
  const r = new MockRpc(); const rcp = pk();
  const q = pk(); r.store.set(q.toBase58(), acc(TK, mintBytes(false)));
  await assert.rejects(buildWithdrawOwed(r, { recipient: rcp.toBase58(), mint: q.toBase58() }), (e: any) => e.status === 404 && e.code === "NO_OWED");
  r.store.set(owedAta(rcp, q, TOKEN_PROGRAM).toBase58(), acc(TK, tokenAcc(q, owedAuthority(rcp, q), 750_000n)));
  const out: any = await buildWithdrawOwed(r, { recipient: rcp.toBase58(), mint: q.toBase58() });
  const x = decode(out.tx);
  assert.equal(x.ixs.length, 2); assert.equal(x.ixs[0].program, "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
  const w = x.ixs[1]; assert.equal(w.program, PID()); assert.deepEqual([...w.data], [4]);
  assert.deepEqual(w.accounts.map((a) => a.key), [rcp, q, owedAuthority(rcp, q), owedAta(rcp, q, TOKEN_PROGRAM), ata(rcp, q, TOKEN_PROGRAM), TOKEN_PROGRAM].map(String));
  assert.deepEqual(w.accounts.map((a) => [a.s, a.w]), [[true, true /* fee payer, so writable at the tx level */], [false, false], [false, false], [false, true], [false, true], [false, false]]);
  assert.equal(out.owed.amount, "750000"); assert.equal(out.destinationCreated, true); assert.deepEqual(out.signers, [rcp.toBase58()]);
  // frozen destination
  r.store.set(ata(rcp, q, TOKEN_PROGRAM).toBase58(), acc(TK, tokenAcc(q, rcp, 0n, { state: 2 })));
  await assert.rejects(buildWithdrawOwed(r, { recipient: rcp.toBase58(), mint: q.toBase58() }), (e: any) => e.status === 409 && e.code === "BAD_DESTINATION");
  // to another plain token account (not an ATA) + Token-2022 -> accs[6] Memo
  const m2 = pk(); r.store.set(m2.toBase58(), acc(T22, mintBytes(true, [[18, Buffer.alloc(64)]])));
  r.store.set(owedAta(rcp, m2, TOKEN_2022_PROGRAM).toBase58(), acc(T22, tokenAcc(m2, owedAuthority(rcp, m2), 3n, { t22: true })));
  const dest = pk(); r.store.set(dest.toBase58(), acc(T22, tokenAcc(m2, rcp, 0n, { t22: true, memo: true })));
  const o2: any = await buildWithdrawOwed(r, { recipient: rcp.toBase58(), mint: m2.toBase58(), destination: dest.toBase58() });
  const w2 = decode(o2.tx).ixs.find((i) => i.program === PID())!;
  assert.equal(w2.accounts.length, 7); assert.equal(w2.accounts[4].key, dest.toBase58()); assert.equal(w2.accounts[6].key, MEMO_PROGRAM.toBase58());
  // owed lookup
  const ow: any = await owedOf(r, rcp.toBase58(), [q.toBase58(), m2.toBase58(), pk().toBase58()].join(","));
  assert.deepEqual(ow.owed.map((x: any) => x.amount), ["750000", "3"]);
});

test("owed pair dedup and order, pool-specific ALT addresses, recipient account status", () => {
  const a = pk(), b = pk(), m0 = pk(), m1 = pk();
  const { metas, pairs } = owedMetas([
    { role: "creator", wallet: a, mint: m0, prog: TOKEN_PROGRAM }, { role: "creator", wallet: a, mint: m1, prog: TOKEN_PROGRAM },
    { role: "integrator", wallet: a, mint: m0, prog: TOKEN_PROGRAM }, { role: "integrator", wallet: a, mint: m1, prog: TOKEN_PROGRAM },
    { role: "plinth", wallet: b, mint: m0, prog: TOKEN_PROGRAM }, { role: "plinth", wallet: b, mint: m1, prog: TOKEN_PROGRAM },
  ]);
  assert.equal(pairs.length, 4); assert.equal(metas.length, 8);
  const alt = lpAltAddresses(pairs);
  assert.equal(alt.length, lpStaticAddresses().length + 8); assert.deepEqual(alt.slice(0, 11).map(String), lpStaticAddresses().map(String));
  const m = pk(), w = pk();
  assert.equal(recipientStatus(null, w, m, TOKEN_PROGRAM).status, "missing");
  assert.equal(recipientStatus(acc(TK, tokenAcc(m, w, 0n)), w, m, TOKEN_PROGRAM).status, "ok");
  assert.equal(recipientStatus(acc(TK, tokenAcc(m, pk(), 0n)), w, m, TOKEN_PROGRAM).reason, "OWNER_CHANGED");
  assert.equal(recipientStatus(acc(T22, tokenAcc(m, w, 0n, { t22: true, memo: true })), w, m, TOKEN_2022_PROGRAM).status, "memo");
});
