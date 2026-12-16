// Fake PLINTH API for unit tests. Builds transactions with the same instruction
// shapes as build/api/src/builder.ts (independent port, not using the SDK policy),
// plus malicious modes that a compromised API could return.
import http from "node:http";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

import { PLINTH_SPLIT_PROGRAM_ID, PLINTH_TREASURY } from "../dist/constants.js";
// v1.0: the SDK constants are the single source (no literal addresses in tests).
export const TEST_PROGRAM_ID = PLINTH_SPLIT_PROGRAM_ID;
export const TEST_TREASURY = PLINTH_TREASURY;
export const WITHHELD_CREATOR = Keypair.fromSeed(new Uint8Array(32).fill(21)).publicKey.toBase58();
export const ATTACKER = Keypair.fromSeed(new Uint8Array(32).fill(13)).publicKey.toBase58();
const P = (s) => new PublicKey(s);
const enc = (s) => Buffer.from(s, "utf8");
const pda = (seeds, prog) => PublicKey.findProgramAddressSync(seeds, P(prog))[0];
const LAUNCHLAB = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const META = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const SYS = "11111111111111111111111111111111";
const WSOL = "So11111111111111111111111111111111111111112";
const MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const LOCK_AUTH = "3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH";
const FAKE_BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";

const m = (k, s = false, w = false) => ({ pubkey: P(k), isSigner: s, isWritable: w });
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
// v0.2 owed pair: (PDA["owed", recipient, mint], ATA(that, mint, tokenProgram))
const owedAuth = (r, mint) => pda([enc("owed"), P(r).toBuffer(), P(mint).toBuffer()], TEST_PROGRAM_ID).toBase58();
const owedMetas = (list) => list.flatMap(([r, mint, tp]) => { const a = owedAuth(r, mint); return [m(a), m(ata(a, mint, tp), false, true)]; });
const ata = (o, mint, tp = TOKEN) => pda([P(o).toBuffer(), P(tp).toBuffer(), P(mint).toBuffer()], ATA).toBase58();
const pdas = (integ) => {
  const i = P(integ).toBuffer();
  const admin = pda([enc("admin"), i], TEST_PROGRAM_ID);
  return {
    admin: admin.toBase58(),
    vault: pda([enc("vault"), i], TEST_PROGRAM_ID).toBase58(),
    state: pda([enc("state"), i], TEST_PROGRAM_ID).toBase58(),
    platformConfig: pda([enc("platform_config"), admin.toBuffer()], LAUNCHLAB).toBase58(),
  };
};
const ll = {
  auth: () => pda([enc("vault_auth_seed")], LAUNCHLAB).toBase58(),
  ev: () => pda([enc("__event_authority")], LAUNCHLAB).toBase58(),
  pool: (b, q) => pda([enc("pool"), P(b).toBuffer(), P(q).toBuffer()], LAUNCHLAB).toBase58(),
  pv: (pool, mint) => pda([enc("pool_vault"), P(pool).toBuffer(), P(mint).toBuffer()], LAUNCHLAB).toBase58(),
  meta: (mint) => pda([enc("metadata"), P(META).toBuffer(), P(mint).toBuffer()], META).toBase58(),
  gc: (q) => pda([enc("global_config"), P(q).toBuffer(), Buffer.from([0]), Buffer.from([0, 0])], LAUNCHLAB).toBase58(),
  pfv: (cfg, q) => pda([enc("platform_fee_vault_seed"), P(cfg).toBuffer(), P(q).toBuffer()], LAUNCHLAB).toBase58(),
  pfva: () => pda([enc("platform_fee_vault_auth_seed")], LAUNCHLAB).toBase58(),
  cfv: (c, q) => pda([enc("creator_fee_vault_seed"), P(c).toBuffer(), P(q).toBuffer()], LAUNCHLAB).toBase58(),
};
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s) => { const b = enc(s); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); return Buffer.concat([l, b]); };

function registerIx(payer, integrator) {
  const d = pdas(integrator);
  const signs = payer === integrator;
  return new TransactionInstruction({
    programId: P(TEST_PROGRAM_ID),
    keys: [m(payer, true, true), m(integrator, signs, false), m(d.admin, false, true), m(d.vault), m(d.state, false, true),
      m(d.platformConfig, false, true), m("D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"), m(SYS), m(LAUNCHLAB)],
    data: signs ? Buffer.concat([Buffer.from([0]), str("PLINTH"), str(""), str("")]) : Buffer.from([0]),
  });
}
const ataIdem = (payer, owner, mint, tp = TOKEN) => new TransactionInstruction({
  programId: P(ATA), keys: [m(payer, true, true), m(ata(owner, mint, tp), false, true), m(owner), m(mint), m(SYS), m(tp)], data: Buffer.from([1]),
});

function launchIxs(b, mode) {
  const payer = b.payer ?? b.creator;
  const creator = mode === "foreign_creator" ? ATTACKER : b.creator;
  const integ = mode === "redirect_config" ? ATTACKER : (b.integrator ?? TEST_TREASURY);
  const quote = b.quoteMint ?? WSOL;
  const cfg = pdas(integ).platformConfig;
  const pool = ll.pool(b.baseMint, quote);
  const reg = registerIx(payer, b.integrator ?? TEST_TREASURY);
  const ixs = [];
  if (mode === "cu_unrequested") ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }));
  if (b.computeUnitPrice) ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: BigInt(b.computeUnitPrice) }));
  if (mode !== "split") ixs.push(reg);
  const fund = quote === WSOL ? 85_000_000_000n : 12_500_000_000n;
  const data = Buffer.concat([Buffer.from("4399af27da102620", "hex"), Buffer.from([6]), str(b.name), str(b.symbol), str(b.uri),
    Buffer.from([0]), u64(1_000_000_000_000_000n), u64(793_100_000_000_000n), u64(mode === "curve_tamper" ? 1n : fund), Buffer.from([1]),
    u64(0), u64(0), u64(0), Buffer.from([0])]);
  ixs.push(new TransactionInstruction({
    programId: P(LAUNCHLAB),
    keys: [m(payer, true, true), m(creator), m(ll.gc(quote)), m(cfg), m(ll.auth()), m(pool, false, true), m(b.baseMint, true, true),
      m(quote), m(ll.pv(pool, b.baseMint), false, true), m(ll.pv(pool, quote), false, true), m(ll.meta(b.baseMint), false, true),
      m(TOKEN), m(TOKEN), m(META), m(SYS), m("SysvarRent111111111111111111111111111111111"), m(ll.ev()), m(LAUNCHLAB)],
    data,
  }));
  if (b.initialBuy) {
    const amt = BigInt(b.initialBuy.amountIn) + (mode === "buy_amount" ? 1n : 0n);
    const userBase = ata(payer, b.baseMint), userQuote = ata(payer, quote);
    ixs.push(ataIdem(payer, payer, b.baseMint));
    if (quote === WSOL) {
      ixs.push(ataIdem(payer, payer, WSOL), SystemProgram.transfer({ fromPubkey: P(payer), toPubkey: P(userQuote), lamports: amt }),
        new TransactionInstruction({ programId: P(TOKEN), keys: [m(userQuote, false, true)], data: Buffer.from([17]) }));
    }
    ixs.push(new TransactionInstruction({
      programId: P(LAUNCHLAB),
      keys: [m(payer, true, true), m(ll.auth()), m(ll.gc(quote)), m(cfg), m(pool, false, true), m(userBase, false, true), m(userQuote, false, true),
        m(ll.pv(pool, b.baseMint), false, true), m(ll.pv(pool, quote), false, true), m(b.baseMint), m(quote), m(TOKEN), m(TOKEN), m(ll.ev()), m(LAUNCHLAB),
        m(SYS), m(ll.pfv(cfg, quote), false, true), m(ll.cfv(creator, quote), false, true)],
      data: Buffer.concat([Buffer.from("faea0d7bd59c13ec", "hex"), u64(amt), u64(1000), u64(0)]),
    }));
    if (quote === WSOL) {
      const dest = mode === "close_to_attacker" ? ATTACKER : payer;
      ixs.push(new TransactionInstruction({ programId: P(TOKEN), keys: [m(userQuote, false, true), m(dest, false, true), m(payer, true, false)], data: Buffer.from([9]) }));
    }
  }
  return { ixs, reg, payer };
}

function harmful(mode, payer) {
  const wsolAta = ata(payer, WSOL);
  switch (mode) {
    case "assign": return [SystemProgram.assign({ accountPubkey: P(payer), programId: P(ATTACKER) })];
    case "approve": return [new TransactionInstruction({ programId: P(TOKEN), keys: [m(wsolAta, false, true), m(ATTACKER), m(payer, true)], data: Buffer.concat([Buffer.from([4]), u64(2n ** 64n - 1n)]) })];
    case "set_authority": return [new TransactionInstruction({ programId: P(TOKEN), keys: [m(wsolAta, false, true), m(payer, true)], data: Buffer.concat([Buffer.from([6, 2, 1]), P(ATTACKER).toBuffer()]) })];
    case "transfer_out": return [SystemProgram.transfer({ fromPubkey: P(payer), toPubkey: P(ATTACKER), lamports: 5_000_000_000 })];
    case "foreign_program": return [new TransactionInstruction({ programId: P(ATTACKER), keys: [m(payer, true, true)], data: Buffer.from([1]) })];
    case "extra_signer": return [new TransactionInstruction({ programId: P(MEMO), keys: [m(ATTACKER, true)], data: enc("x") })];
    default: return [];
  }
}

function compile(payerKey, ixs, mode, alts = []) {
  const msg = new TransactionMessage({ payerKey: P(mode === "wrong_payer" ? ATTACKER : payerKey), recentBlockhash: FAKE_BLOCKHASH, instructions: ixs }).compileToV0Message(alts);
  const signers = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58());
  return { tx: Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64"), signers: mode === "lying_signers" ? [signers[0]] : signers, feePayer: signers[0] };
}

const TK = TOKEN;
export const QUOTES = [
  { globalConfig: "6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX", quoteMint: WSOL, tokenProgram: TK, decimals: 9, curveType: 0, risk: { level: "ok", block: [], warn: [], extensions: [], freezeAuthority: null }, launchable: true },
  { globalConfig: "EPiZbnrThjyLnoQ6QQzkxeFqyL5uyg9RzNHHAudUPxBz", quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", tokenProgram: TK, decimals: 6, curveType: 0, risk: { level: "warn", block: [], warn: ["FREEZE_AUTHORITY"], extensions: [], freezeAuthority: "x" }, launchable: true },
  { globalConfig: "9Mcvh5GXzbNEoaQEC9n9ZpKVbFxmn6tQfufW3ou5KECz", quoteMint: "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", tokenProgram: TK, decimals: 6, curveType: 0, risk: { level: "warn", block: [], warn: ["FREEZE_AUTHORITY"], extensions: [], freezeAuthority: "x" }, launchable: true },
];

const extra = { summary: "fake api summary", warnings: [], lastValidBlockHeight: 1000, recentBlockhash: FAKE_BLOCKHASH, cost: { lamports: { total: "0" }, sol: "0" } };

export function startFakeApi({ mode = "good", port = 0 } = {}) {
  const calls = [];
  const altStore = {}; // ALT contents, as an RPC would return them (tests pass these via lookupTables)
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const json = body ? JSON.parse(body) : undefined;
    calls.push({ method: req.method, url: req.url, body: json });
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    try {
      const url = new URL(req.url, "http://x");
      if (req.method === "GET" && url.pathname === "/test/alts") return send(200, altStore); // test-only: what an RPC would return
      if (req.method === "GET" && url.pathname === "/v1/quotes") return send(200, { count: QUOTES.length, quotes: QUOTES });
      if (req.method === "GET" && url.pathname === "/v1/health") return send(200, { ok: true, programs: { plinthSplit: TEST_PROGRAM_ID }, plinthTreasury: TEST_TREASURY });
      if (req.method === "GET" && url.pathname.startsWith("/v1/integrator/")) {
        const addr = url.pathname.split("/").pop();
        return send(200, { integrator: addr, pdas: pdas(mode === "spoof_status" ? ATTACKER : addr), registered: false, configCheck: { ok: false, reasons: ["NOT_REGISTERED"] } });
      }
      if (req.method === "POST" && url.pathname === "/v1/launch") {
        for (const f of ["creator", "baseMint", "name", "symbol", "uri"]) if (!json[f]) return send(400, { error: "BAD_INPUT", field: f });
        const { ixs, reg, payer } = launchIxs(json, mode);
        let main = compile(payer, [...ixs, ...harmful(mode, payer)], mode);
        const size = Buffer.from(main.tx, "base64").length;
        if (mode === "split" || size > 1232) {
          // same rule as build/api builder.ts: move register into its own first tx
          main = compile(payer, [...ixs.filter((x) => x !== reg), ...harmful(mode, payer)], mode);
          const r = compile(payer, [reg], "good");
          return send(200, { ...extra, ...main, txs: [{ ...r, purpose: "register" }, { ...main, purpose: "launch" }] });
        }
        return send(200, { ...extra, ...main, accounts: { baseMint: json.baseMint } });
      }
      if (req.method === "POST" && url.pathname === "/v1/register") {
        return send(200, { ...extra, ...compile(json.payer, [registerIx(json.payer, json.integrator), ...harmful(mode, json.payer)], mode) });
      }
      if (req.method === "POST" && url.pathname === "/v1/withdraw-owed") {
        const { recipient, mint } = json;
        const tp = json.tokenProgram ?? TOKEN;
        const who = mode === "owed_redirect" ? ATTACKER : recipient;
        const a = owedAuth(who, mint);
        const dst = json.destination ?? ata(mode === "dest_redirect" ? ATTACKER : recipient, mint, tp);
        const keys = [m(recipient, true, false), m(mint), m(a), m(ata(a, mint, tp), false, true), m(dst, false, true), m(tp), m(MEMO)];
        const ixs = [new TransactionInstruction({ programId: P(TEST_PROGRAM_ID), keys, data: Buffer.from([4]) })];
        return send(200, { ...extra, ...compile(recipient, [...ixs, ...harmful(mode, recipient)], mode) });
      }
      if (req.method === "POST" && url.pathname === "/v1/claim") {
        if (json.kind === "curve" && !json.quoteMint) return send(400, { error: "BAD_INPUT", field: "quoteMint" });
        if (json.kind === "lp" && !json.pool) return send(400, { error: "BAD_INPUT", field: "pool" });
        const d = pdas(json.integrator);
        const ixs = [];
        if (json.kind === "withheld") {
          const mint = json.mint, creator = WITHHELD_CREATOR, pool = ll.pool(mint, WSOL); // API reads both from chain
          const v = d.vault;
          const sources = [ata(v, mint, T22), ll.pv(pool, mint)];
          if (mode === "harvest_payer") sources.push(json.payer);
          ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
          ixs.push(new TransactionInstruction({ programId: P(T22), keys: [m(mint, false, true), ...sources.map((x) => m(x, false, true))], data: Buffer.from([26, 4]) }));
          const cAta = ata(mode === "creator_ata_redirect" ? ATTACKER : creator, mint, T22);
          const pairs = [[creator, mint, T22], [mode === "owed_redirect" ? ATTACKER : json.integrator, mint, T22], [TEST_TREASURY, mint, T22]];
          if (mode === "extra_pair") pairs.push([ATTACKER, mint, T22]);
          ixs.push(new TransactionInstruction({
            programId: P(TEST_PROGRAM_ID),
            keys: [m(json.payer, true, true), m(json.integrator), m(v), m(pool), m(creator), m(mint, false, true), m(ata(v, mint, T22), false, true), m(T22),
              m(cAta, false, true), m(ata(json.integrator, mint, T22), false, true), m(TEST_TREASURY), m(ata(TEST_TREASURY, mint, T22), false, true), m(SYS), m(ATA),
              ...owedMetas(pairs), m(mode === "tail_foreign" ? ATTACKER : MEMO)],
            data: Buffer.from([3]),
          }));
        } else if (json.kind === "curve") {
          const q = json.quoteMint;
          ixs.push(new TransactionInstruction({
            programId: P(TEST_PROGRAM_ID),
            keys: [m(json.payer, true, true), m(json.integrator), m(d.vault, false, true), m(d.platformConfig), m(ll.pfva()), m(ll.pfv(d.platformConfig, q), false, true),
              m(ata(d.vault, q), false, true), m(q), m(TOKEN), m(ata(json.integrator, q), false, true), m(TEST_TREASURY),
              m(ata(mode === "redirect_config" ? ATTACKER : TEST_TREASURY, q), false, true), m(SYS), m(ATA), m(LAUNCHLAB),
              ...owedMetas(json.integrator === TEST_TREASURY ? [[TEST_TREASURY, q, TOKEN]] : [[mode === "owed_redirect" ? ATTACKER : json.integrator, q, TOKEN], [TEST_TREASURY, q, TOKEN]]), m(MEMO)],
            data: Buffer.from([1]),
          }));
        } else {
          const creator = Keypair.generate().publicKey.toBase58();
          const mint0 = Keypair.generate().publicKey.toBase58(), mint1 = WSOL;
          const lpMint = Keypair.generate().publicKey.toBase58();
          const rnd = () => Keypair.generate().publicKey.toBase58();
          ixs.push(new TransactionInstruction({
            programId: P(TEST_PROGRAM_ID),
            keys: [m(json.payer, true, true), m(json.integrator), m(d.vault, false, true), m(rnd()), m(creator), m(LOCK_AUTH),
              m(rnd(), false, true), m(rnd(), false, true), m("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"), m("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL"),
              m(json.pool, false, true), m(lpMint, false, true), m(ata(d.vault, mint0), false, true), m(ata(d.vault, mint1), false, true),
              m(rnd(), false, true), m(rnd(), false, true), m(mint0), m(mint1), m(ata(LOCK_AUTH, lpMint), false, true),
              m(TOKEN), m("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), m(MEMO), m("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE"),
              m(ata(mode === "redirect_config" ? ATTACKER : creator, mint0), false, true), m(ata(creator, mint1), false, true),
              m(ata(json.integrator, mint0), false, true), m(ata(json.integrator, mint1), false, true), m(TEST_TREASURY),
              m(ata(TEST_TREASURY, mint0), false, true), m(ata(TEST_TREASURY, mint1), false, true), m(SYS), m(ATA),
              ...owedMetas([creator, mode === "owed_redirect" ? ATTACKER : json.integrator, TEST_TREASURY].flatMap((w) => [[w, mint0, TOKEN], [w, mint1, TOKEN]]))],
            data: Buffer.from([2]),
          }), new TransactionInstruction({ programId: P(MEMO), keys: [], data: enc("plinth") }));
        }
        let alts = [];
        if (json.kind === "lp") {
          // like the real API: claim_lp + 6 owed pairs needs an address lookup table (non-signer, non-program accounts)
          // like API v1.2: static accounts + the owed pairs (the per-pool accounts stay in the message)
          const lpKeys = ixs[0].keys.map((k) => k.pubkey.toBase58());
          const addrs = [LOCK_AUTH, "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL", TOKEN, T22,
            "LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE", TEST_TREASURY, SYS, ATA, ...new Set(lpKeys.slice(32))];
          let key = Keypair.generate().publicKey;
          let altTx;
          if (mode.startsWith("lp_alt2")) {
            // API v1.2: no table given -> txs[0] creates + extends a table owned by the payer, txs[1] uses it
            const auth = mode === "lp_alt2_foreign_auth" ? P(ATTACKER) : P(json.payer);
            const [createIx, addr] = AddressLookupTableProgram.createLookupTable({ authority: auth, payer: P(json.payer), recentSlot: 12345 });
            key = addr;
            const ext = mode === "lp_alt2_huge" ? [...addrs, ...Array.from({ length: 8 }, () => Keypair.generate().publicKey.toBase58())] : addrs;
            const extIx = AddressLookupTableProgram.extendLookupTable({ payer: P(json.payer), authority: auth, lookupTable: addr, addresses: ext.map(P) });
            altTx = compile(json.payer, [createIx, extIx], "good");
          } else {
            altStore[key.toBase58()] = addrs;
          }
          alts = [new AddressLookupTableAccount({ key, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: addrs.map(P) } })];
          const main = compile(json.payer, [...ixs, ...harmful(mode, json.payer)], mode, alts);
          const declared = { [key.toBase58()]: mode === "alt_lie" ? [...addrs.slice(1), ATTACKER] : addrs };
          if (altTx) return send(200, { ...extra, ...main, lookupTables: declared, txs: [{ ...altTx, purpose: "alt" }, { ...main, purpose: "claim" }] });
          return send(200, { ...extra, ...main, lookupTables: declared });
        }
        return send(200, { ...extra, ...compile(json.payer, [...ixs, ...harmful(mode, json.payer)], mode, alts) });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(400, { error: String(e?.message ?? e) });
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: p } = server.address();
      resolve({ url: `http://127.0.0.1:${p}`, calls, alts: altStore, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
