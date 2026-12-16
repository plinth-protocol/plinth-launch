import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import {
  PlinthClient,
  deriveIntegratorPdas,
  isValidAddress,
  splitAmount,
  signTx,
  sendSigned,
  TxVerificationError,
  withFreshBlockhash,
  blockhashOffset,
  matchTemplates,
  launchTemplates,
  PLINTH_SPLIT_PROGRAM_ID,
  PLINTH_TREASURY,
} from "../dist/index.js";
import { startFakeApi, TEST_PROGRAM_ID, TEST_TREASURY, WITHHELD_CREATOR, ATTACKER } from "./fake_api.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const here = path.dirname(fileURLToPath(import.meta.url));
const newAddr = () => Keypair.generate().publicKey.toBase58();

function fakeConnection() {
  const sent = [];
  let n = 0;
  return {
    sent,
    async sendRawTransaction(raw) {
      sent.push(raw);
      return Buffer.from(VersionedTransaction.deserialize(raw).signatures[0]).toString("hex").slice(0, 16);
    },
    async confirmTransaction() {
      return { value: { err: null } };
    },
    // v1.0.1: multi-tx sequences re-stamp later txs with a fresh blockhash and wait for created accounts
    async getLatestBlockhash() {
      n++;
      return { blockhash: Keypair.fromSeed(new Uint8Array(32).fill(100 + n)).publicKey.toBase58(), lastValidBlockHeight: 5000 + n };
    },
    async getAccountInfo() {
      return { lamports: 1 };
    },
  };
}
async function withApi(mode, fn) {
  const api = await startFakeApi({ mode });
  try {
    return await fn(api, new PlinthClient({ baseUrl: api.url }));
  } finally {
    await api.close();
  }
}

test("deployment constants are fixed in the package (test values until day 16)", () => {
  assert.equal(PLINTH_SPLIT_PROGRAM_ID, TEST_PROGRAM_ID);
  assert.equal(PLINTH_TREASURY, TEST_TREASURY);
  const c = new PlinthClient();
  assert.equal(c.programId, TEST_PROGRAM_ID);
  assert.equal(c.treasury, TEST_TREASURY);
});

test("default API base URL is the hosted builder; requests go to <base>/v1/...; local API via baseUrl", async () => {
  const sdk = await import("../dist/index.js");
  assert.equal(sdk.DEFAULT_BASE_URL, "https://plinth-launch.atlas-edge.workers.dev/api");
  assert.equal(sdk.LOCAL_BASE_URL, "http://127.0.0.1:8787");
  const seen = [];
  const f = async (url) => { seen.push(String(url)); return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }); };
  await new PlinthClient({ fetch: f }).health();
  await new PlinthClient({ baseUrl: sdk.LOCAL_BASE_URL + "/", fetch: f }).health();
  assert.deepEqual(seen, ["https://plinth-launch.atlas-edge.workers.dev/api/v1/health", "http://127.0.0.1:8787/v1/health"]);
});

test("address validation", () => {
  assert.equal(isValidAddress(SOL), true);
  assert.equal(isValidAddress(newAddr()), true);
  assert.equal(isValidAddress("11111111111111111111111111111111"), false);
  assert.equal(isValidAddress("0OIl" + "1".repeat(40)), false);
  assert.equal(isValidAddress("abc"), false);
  assert.equal(isValidAddress(undefined), false);
  assert.equal(isValidAddress(SOL + " "), false);
});

test("split formula: 75/25, dust to PLINTH, sum invariant", () => {
  assert.deepEqual(splitAmount(100n), { integrator: 75n, plinth: 25n });
  assert.deepEqual(splitAmount(1n), { integrator: 0n, plinth: 1n });
  assert.deepEqual(splitAmount(3n), { integrator: 2n, plinth: 1n });
  for (const x of [0n, 7n, 999n, 18446744073709551615n]) {
    const s = splitAmount(x);
    assert.equal(s.integrator + s.plinth, x);
  }
});

test("PDA derivation is deterministic and integrator-specific", () => {
  const a = newAddr(), b = newAddr();
  const pa = deriveIntegratorPdas(TEST_PROGRAM_ID, a);
  assert.deepEqual(pa, deriveIntegratorPdas(TEST_PROGRAM_ID, a));
  assert.notEqual(pa.vault, deriveIntegratorPdas(TEST_PROGRAM_ID, b).vault);
});

test("launch with integrator + SOL initial buy: exact match, sign (wallet then mint), send", () =>
  withApi("good", async (api, c) => {
    const wallet = Keypair.generate();
    const integrator = newAddr();
    const prep = await c.prepareLaunch({ creator: wallet.publicKey.toBase58(), name: "Cat", symbol: "CAT", uri: "https://x/cat.json", quoteMint: SOL, integrator, initialBuy: { amountIn: "1000000", slippageBps: 100 } });
    assert.equal(prep.report.pdaChecked, true);
    // register + init + buy exceeds 1232 B, so the API splits: [register] then [launch + buy]
    assert.equal(prep.txs.length, 2);
    assert.deepEqual(prep.policy[0].matched, ["plinth_split.register"]);
    assert.deepEqual(prep.policy[1].matched, [
      "LaunchLab.initialize_v2", "ATA.create_idempotent(buyer base)", "ATA.create_idempotent(buyer WSOL)",
      "System.Transfer(payer -> own WSOL ATA, initialBuy)", "Token.SyncNative(own WSOL ATA)", "LaunchLab.buy_exact_in", "Token.CloseAccount(own WSOL ATA -> payer)",
    ]);
    assert.equal(api.calls.at(-1).body.baseMint, prep.mintKeypair.publicKey.toBase58());
    const conn = fakeConnection();
    await sendSigned(await signTx(prep.tx, wallet, [prep.mintKeypair]), conn);
    const sent = VersionedTransaction.deserialize(conn.sent[0]);
    assert.ok(sent.signatures.every((s) => s.some((b) => b !== 0)));
  }));

test("one-call launch with a wallet-adapter signer (direct launch -> treasury config)", () =>
  withApi("good", async (api, c) => {
    const kp = Keypair.generate();
    let called = 0;
    const adapter = { publicKey: kp.publicKey, async signTransaction(tx) { called++; tx.sign([kp]); return tx; } };
    const conn = fakeConnection();
    const out = await c.launch({ name: "Dog", symbol: "DOG", uri: "https://x/d.json", quoteMint: SOL }, adapter, conn);
    assert.equal(typeof out.mint, "string");
    assert.equal(called, 1);
    assert.equal(api.calls.at(-1).body.integrator, undefined);
  }));

test("split response (register tx then launch tx) is verified and sent in order", () =>
  withApi("split", async (_api, c) => {
    const kp = Keypair.generate();
    const conn = fakeConnection();
    const out = await c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: newAddr() }, kp, conn);
    assert.equal(out.signatures.length, 2);
    assert.equal(conn.sent.length, 2);
  }));

// ---- malicious API responses: every one must be refused before signing ----
for (const [mode, re] of [
  ["wrong_payer", /fee payer/],
  ["foreign_program", /allowlist|not allowed/],
  ["redirect_config", /not allowed|account 3/],
  ["extra_signer", /unexpected required signer|not allowed/],
  ["lying_signers", /signers list differs/],
  ["assign", /not allowed/],
  ["approve", /not allowed/],
  ["set_authority", /not allowed/],
  ["transfer_out", /not allowed/],
  ["foreign_creator", /not allowed|account 1/],
  ["close_to_attacker", /not allowed/],
  ["cu_unrequested", /not allowed|compute unit price/],
  ["buy_amount", /not allowed|amountIn/],
  ["curve_tamper", /not allowed|totalFundRaisingB/],
]) {
  test(`malicious API mode ${mode} is refused before signing`, () =>
    withApi(mode, async (_api, c) => {
      await assert.rejects(
        c.prepareLaunch({ creator: newAddr(), name: "A", symbol: "A", uri: "https://x/a.json", quoteMint: SOL, integrator: newAddr(), initialBuy: { amountIn: "5000" } }),
        (e) => e instanceof TxVerificationError && re.test(e.message),
      );
    }));
}

for (const mode of ["assign", "approve", "transfer_out", "foreign_program"]) {
  test(`register / claim_curve / claim_lp with appended ${mode} are refused`, () =>
    withApi(mode, async (_api, c) => {
      const payer = newAddr(), integrator = newAddr();
      await assert.rejects(c.prepareRegister({ payer, integrator }), TxVerificationError);
      await assert.rejects(c.prepareClaim({ payer, integrator, kind: "curve", quoteMint: SOL }), TxVerificationError);
      await assert.rejects(c.prepareClaim({ payer, integrator, kind: "lp", pool: newAddr() }, { lookupTables: _api.alts }), TxVerificationError);
    }));
}

test("claim with a redirected recipient ATA is refused", () =>
  withApi("redirect_config", async (_api, c) => {
    const payer = newAddr(), integrator = newAddr();
    await assert.rejects(c.prepareClaim({ payer, integrator, kind: "curve", quoteMint: SOL }), /derived address/);
    await assert.rejects(c.prepareClaim({ payer, integrator, kind: "lp", pool: newAddr() }, { lookupTables: _api.alts }), /derived address/);
  }));

test("audit repro sdk_verify_bypass: cases A, B, C are all refused now", () => {
  const script = path.resolve(here, "audit_sdk_verify_bypass.mjs");
  const out = execFileSync(process.execPath, [script], { encoding: "utf8" });
  const lines = out.trim().split(/\r?\n/).filter((l) => /^[ABC]_/.test(l));
  assert.equal(lines.length, 3, out);
  for (const l of lines) {
    const res = JSON.parse(l.slice(l.indexOf(" ") + 1));
    assert.equal(res.acceptedBySdk, false, l);
  }
  console.log("AUDIT_REPRO", out.trim().replace(/\r?\n/g, " || "));
});

test("programId or treasury null -> launch()/claim()/prepare refuse", () =>
  withApi("good", async (api) => {
    const kp = Keypair.generate();
    for (const opts of [{ programId: null }, { treasury: null }]) {
      const c = new PlinthClient({ baseUrl: api.url, ...opts });
      await assert.rejects(c.launch({ name: "A", symbol: "A", uri: "https://x/a.json" }, kp, fakeConnection()), /not set/);
      await assert.rejects(c.claim({ integrator: newAddr(), kind: "curve", quoteMint: SOL }, kp, fakeConnection()), /not set/);
      await assert.rejects(c.prepareRegister({ payer: newAddr(), integrator: newAddr() }), /not set/);
    }
  }));

test("register, claim curve and claim lp prepare + exact match", () =>
  withApi("good", async (_api, c) => {
    const payer = Keypair.generate();
    const integrator = newAddr();
    const r = await c.prepareRegister({ payer: payer.publicKey.toBase58(), integrator });
    assert.deepEqual(r.policy[0].matched, ["plinth_split.register"]);
    const cl = await c.prepareClaim({ payer: payer.publicKey.toBase58(), integrator, kind: "curve", quoteMint: SOL });
    assert.deepEqual(cl.policy[0].matched, ["plinth_split.claim_curve"]);
    const lp = await c.prepareClaim({ payer: payer.publicKey.toBase58(), integrator, kind: "lp", pool: newAddr() }, { lookupTables: _api.alts });
    assert.deepEqual(lp.policy[0].matched, ["plinth_split.claim_lp", "Memo(plinth)"]);
    const conn = fakeConnection();
    await c.claim({ integrator, kind: "curve", quoteMint: SOL }, payer, conn);
    assert.equal(conn.sent.length, 1);
  }));

test("quotes search and integrator status", () =>
  withApi("good", async (_api, c) => {
    assert.equal((await c.quotes()).length, 3);
    assert.equal((await c.quotes("so111")).length, 1);
    const integ = newAddr();
    assert.equal((await c.integrator(integ)).integrator, integ);
  }));

test("spoofed integrator status PDAs are refused", () =>
  withApi("spoof_status", async (_api, c) => {
    await assert.rejects(c.integrator(newAddr()), /differs from locally derived/);
  }));

test("payer different from creator: payer must be the fee payer", () =>
  withApi("good", async (api, c) => {
    const creator = newAddr(), payer = newAddr();
    const prep = await c.prepareLaunch({ creator, payer, name: "A", symbol: "A", uri: "https://x/a.json" });
    assert.equal(prep.report.feePayer, payer);
    assert.equal(api.calls.at(-1).body.creator, creator);
  }));

test("byte-length limits enforced locally", async () => {
  const c = new PlinthClient({ baseUrl: "http://127.0.0.1:1" });
  const base = { creator: SOL, uri: "u", baseMint: SOL };
  await assert.rejects(c.buildLaunch({ ...base, name: "x".repeat(33), symbol: "A" }), /32 bytes/);
  await assert.rejects(c.buildLaunch({ ...base, name: "A", symbol: "\uAC00\uB098\uB2E4\uB77C" }), /10 bytes/);
});

test("input validation happens before any HTTP call", () =>
  withApi("good", async (api, c) => {
    await assert.rejects(c.buildRegister({ payer: "bad", integrator: SOL }), /invalid Solana address/);
    await assert.rejects(c.integrator("11111111111111111111111111111111"), /invalid Solana address/);
    await assert.rejects(c.buildLaunch({ creator: SOL, name: "a", symbol: "a", uri: "u", quoteMint: SOL, baseMint: SOL, initialBuy: { amountIn: "1.5" } }), /initialBuy/);
    assert.equal(api.calls.length, 0);
  }));

test("API error surfaces status", async () => {
  const api = await startFakeApi();
  try {
    await assert.rejects(new PlinthClient({ baseUrl: api.url + "/nope" }).quotes(), (e) => e.status === 404);
  } finally {
    await api.close();
  }
});

test("missing mint signature is refused at send", () =>
  withApi("good", async (_api, c) => {
    const wallet = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: wallet.publicKey.toBase58(), name: "A", symbol: "A", uri: "https://x/a.json", quoteMint: SOL });
    await assert.rejects(sendSigned(await signTx(prep.tx, wallet), fakeConnection()), /missing signature/);
  }));

test("compute budget only when requested, and exactly at the requested price", () =>
  withApi("good", async (_api, c) => {
    const prep = await c.prepareLaunch({ creator: newAddr(), name: "A", symbol: "A", uri: "https://x/a.json", computeUnitPrice: "1000" });
    assert.ok(prep.policy[0].matched.includes("ComputeBudget.SetComputeUnitPrice"));
  }));

test("split launch stops with a clear error if the register tx fails on-chain", () =>
  withApi("split", async (_api, c) => {
    const conn = fakeConnection();
    conn.confirmTransaction = async () => ({ value: { err: { InstructionError: [0, { Custom: 1 }] } } });
    await assert.rejects(c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: newAddr() }, Keypair.generate(), conn), /register\) failed on-chain.*not sent/);
    assert.equal(conn.sent.length, 1);
  }));

test("split launch without a confirm-capable connection is refused before sending the launch tx", () =>
  withApi("split", async (_api, c) => {
    const conn = fakeConnection();
    delete conn.confirmTransaction;
    await assert.rejects(c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: newAddr() }, Keypair.generate(), conn), /confirmTransaction/);
  }));

test("API v1 extra response fields (quote risk, txs purpose, cost) are tolerated; claim_lp memo accepted", () =>
  withApi("good", async (_api, c) => {
    const lp = await c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }, { lookupTables: _api.alts });
    assert.equal(lp.policy[0].matched.at(-1), "Memo(plinth)");
    const q = await c.quotes();
    assert.ok(q.every((x) => typeof x.quoteMint === "string"));
  }));

// ---------------- v0.2: owed pairs, claim_withheld, withdraw_owed ----------------
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

test("v0.2 claim_curve / claim_lp carry exactly the expected owed pairs (+ Memo account)", () =>
  withApi("good", async (_api, c) => {
    const cl = await c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "curve", quoteMint: SOL });
    assert.deepEqual(cl.policy[0].matched, ["plinth_split.claim_curve"]);
    const lp = await c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }, { lookupTables: _api.alts });
    assert.deepEqual(lp.policy[0].matched, ["plinth_split.claim_lp", "Memo(plinth)"]);
  }));

test("v0.2 claim_withheld: Harvest + claim_withheld + 3 owed pairs + Memo pass; claimWithheld() sends", () =>
  withApi("good", async (api, c) => {
    const mint = newAddr();
    const p = await c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "withheld", mint, quoteMint: SOL, creator: WITHHELD_CREATOR });
    assert.deepEqual(p.policy[0].matched, ["ComputeBudget.SetComputeUnitLimit", "Token2022.HarvestWithheldTokensToMint", "plinth_split.claim_withheld"]);
    // without quoteMint/creator the pool and creator are bound from the tx (the program checks them against PoolState)
    await c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "withheld", mint });
    const conn = fakeConnection();
    await c.claimWithheld({ integrator: newAddr(), mint }, Keypair.generate(), conn);
    assert.equal(conn.sent.length, 1);
    assert.equal(api.calls.at(-1).body.kind, "withheld");
  }));

test("v0.2 withdraw_owed: recipient signs, destination = own ATA; withdrawOwed() sends", () =>
  withApi("good", async (_api, c) => {
    const kp = Keypair.generate();
    const mint = newAddr();
    const p = await c.prepareWithdrawOwed({ recipient: kp.publicKey.toBase58(), mint });
    assert.deepEqual(p.policy[0].matched, ["plinth_split.withdraw_owed"]);
    const own = newAddr(); // explicit destination chosen by the caller
    const p2 = await c.prepareWithdrawOwed({ recipient: kp.publicKey.toBase58(), mint, destination: own, tokenProgram: T22 });
    assert.equal(p2.policy[0].matched.length, 1);
    const conn = fakeConnection();
    await c.withdrawOwed({ mint }, kp, conn);
    assert.equal(conn.sent.length, 1);
  }));

for (const [mode, re] of [
  ["owed_redirect", /owed pair|derived address|not allowed/],
  ["harvest_payer", /not allowed as a harvest source|not allowed/],
  ["creator_ata_redirect", /derived address|not allowed/],
  ["extra_pair", /trailing account count|not allowed/],
  ["tail_foreign", /trailing|not allowed/],
  ["assign", /not allowed/],
  ["approve", /not allowed/],
  ["transfer_out", /not allowed/],
]) {
  test(`v0.2 malicious withheld claim (${mode}) is refused`, () =>
    withApi(mode, async (_api, c) => {
      await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "withheld", mint: newAddr() }), (e) => e instanceof TxVerificationError && re.test(e.message));
    }));
}

for (const [mode, re] of [
  ["owed_redirect", /not allowed/],
  ["dest_redirect", /derived address|not allowed/],
  ["assign", /not allowed/],
  ["transfer_out", /not allowed/],
  ["extra_signer", /not allowed|unexpected required signer/],
  ["wrong_payer", /fee payer/],
]) {
  test(`v0.2 malicious withdraw_owed (${mode}) is refused`, () =>
    withApi(mode, async (_api, c) => {
      await assert.rejects(c.prepareWithdrawOwed({ recipient: newAddr(), mint: newAddr() }), (e) => e instanceof TxVerificationError && re.test(e.message));
    }));
}

test("v0.2 owed pair redirected on claim_curve / claim_lp is refused", () =>
  withApi("owed_redirect", async (_api, c) => {
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "curve", quoteMint: SOL }), /owed pair/);
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }, { lookupTables: _api.alts }), /owed pair/);
  }));

test("v0.2 withheld with a wrong caller-pinned creator or quote is refused", () =>
  withApi("good", async (_api, c) => {
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "withheld", mint: newAddr(), creator: ATTACKER }), /not allowed/);
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "withheld", mint: newAddr(), quoteMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }), /not allowed/);
  }));

test("v0.2 lookup tables: missing contents refused, fetched via connection when given", async () => {
  const { TransactionMessage, AddressLookupTableAccount, PublicKey, TransactionInstruction } = await import("@solana/web3.js");
  const { matchTemplates, withdrawOwedTemplates } = await import("../dist/index.js");
  const kp = Keypair.generate(), mint = newAddr();
  const tpls = withdrawOwedTemplates({ programId: TEST_PROGRAM_ID, recipient: kp.publicKey.toBase58(), mint });
  // build the honest withdraw tx, but load destination + owed ATA from an ALT
  const api = await startFakeApi();
  try {
    const c = new PlinthClient({ baseUrl: api.url });
    const honest = (await c.prepareWithdrawOwed({ recipient: kp.publicKey.toBase58(), mint })).tx;
    const keys = honest.message.staticAccountKeys;
    const ix = honest.message.compiledInstructions[0];
    const ixx = new TransactionInstruction({
      programId: keys[ix.programIdIndex],
      keys: ix.accountKeyIndexes.map((k) => ({ pubkey: keys[k], isSigner: honest.message.isAccountSigner(k), isWritable: honest.message.isAccountWritable(k) })),
      data: Buffer.from(ix.data),
    });
    const altKey = Keypair.generate().publicKey;
    const altAddrs = [keys[ix.accountKeyIndexes[3]], keys[ix.accountKeyIndexes[4]]];
    const alt = new AddressLookupTableAccount({ key: altKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: altAddrs } });
    const msg = new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: honest.message.recentBlockhash, instructions: [ixx] }).compileToV0Message([alt]);
    const { VersionedTransaction } = await import("@solana/web3.js");
    const tx = new VersionedTransaction(msg);
    assert.throws(() => matchTemplates(tx, tpls), /contents not provided/);
    assert.deepEqual(matchTemplates(tx, tpls, { [altKey.toBase58()]: altAddrs.map((a) => a.toBase58()) }).matched, ["plinth_split.withdraw_owed"]);
    // a lookup table that resolves to a different (attacker) destination is refused
    assert.throws(() => matchTemplates(tx, tpls, { [altKey.toBase58()]: [altAddrs[0].toBase58(), ATTACKER] }), /not allowed/);
  } finally {
    await api.close();
  }
});

test("v1.2 claim_lp ALT path: [create+extend table] then claim is verified from the extend contents and sent in order", () =>
  withApi("lp_alt2", async (_api, c) => {
    const kp = Keypair.generate();
    const p = await c.prepareClaim({ payer: kp.publicKey.toBase58(), integrator: newAddr(), kind: "lp", pool: newAddr() });
    assert.equal(p.txs.length, 2);
    assert.deepEqual(p.policy[0].matched, ["AddressLookupTable.create(authority = payer)", "AddressLookupTable.extend"]);
    assert.deepEqual(p.policy[1].matched, ["plinth_split.claim_lp", "Memo(plinth)"]);
    const conn = fakeConnection();
    await c.claim({ integrator: newAddr(), kind: "lp", pool: newAddr() }, kp, conn);
    assert.equal(conn.sent.length, 2);
  }));

for (const mode of ["lp_alt2_foreign_auth", "lp_alt2_huge"]) {
  test(`v1.2 claim_lp ALT path with ${mode} is refused`, () =>
    withApi(mode, async (_api, c) => {
      await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }), TxVerificationError);
    }));
}

test("v1.2 existing table: API-declared contents are cross-checked, never trusted; unknown table without RPC is refused", () =>
  withApi("alt_lie", async (api, c) => {
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }), /contents not provided/);
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }, { lookupTables: api.alts }), /differs from the verified/);
    // fetched through a connection (as from an RPC)
    const conn = { getAddressLookupTable: async (k) => ({ value: { state: { addresses: (api.alts[k.toBase58()] ?? []).map((a) => new (require_pk())(a)) } } }) };
    await assert.rejects(c.prepareClaim({ payer: newAddr(), integrator: newAddr(), kind: "lp", pool: newAddr() }, { connection: conn }), /differs from the verified/);
  }));
function require_pk() { return Keypair.generate().publicKey.constructor; }

test("v1.2 direct-launch curve claim (integrator = treasury) has a single owed pair", () =>
  withApi("good", async (_api, c) => {
    const p = await c.prepareClaim({ payer: newAddr(), integrator: TEST_TREASURY, kind: "curve", quoteMint: SOL });
    assert.deepEqual(p.policy[0].matched, ["plinth_split.claim_curve"]);
  }));

// ---- v1.0.1: multi-tx blockhash freshness ----
const sigOk = (tx, i) => ed25519.verify(tx.signatures[i], tx.message.serialize(), tx.message.staticAccountKeys[i].toBytes());

test("v1.0.1 split launch: slow tx1 confirmation, tx2 gets a blockhash fetched AFTER it and fresh wallet+mint signatures", () =>
  withApi("split", async (_api, c) => {
    const kp = Keypair.generate();
    const conn = fakeConnection();
    const events = [];
    const fresh = Keypair.fromSeed(new Uint8Array(32).fill(77)).publicKey.toBase58();
    conn.confirmTransaction = async (arg) => {
      events.push(["confirm", arg]);
      await new Promise((r) => setTimeout(r, 300)); // tx1 takes long to confirm (old blockhash would be near expiry)
      events.push(["confirmed"]);
      return { value: { err: null } };
    };
    conn.getLatestBlockhash = async (commitment) => {
      events.push(["blockhash", commitment]);
      return { blockhash: fresh, lastValidBlockHeight: 9999 };
    };
    const seen = [];
    conn.getAccountInfo = async (pk, commitment) => {
      seen.push([pk.toBase58(), commitment]);
      events.push(["visible"]);
      return seen.length >= 2 ? { lamports: 1 } : null; // not visible on the first poll
    };
    const integ = newAddr();
    const out = await c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: integ }, kp, conn, { sleep: async () => {} });
    assert.equal(out.signatures.length, 2);
    const t1 = VersionedTransaction.deserialize(conn.sent[0]);
    const t2 = VersionedTransaction.deserialize(conn.sent[1]);
    assert.notEqual(t1.message.recentBlockhash, fresh, "tx1 keeps the API blockhash");
    assert.equal(t2.message.recentBlockhash, fresh, "tx2 re-stamped");
    // order: confirm tx1 -> confirmed -> wait platform config visible -> fetch blockhash -> (sign, send tx2)
    assert.deepEqual(events.map((e) => e[0]), ["confirm", "confirmed", "visible", "visible", "blockhash"]);
    assert.equal(events[4][1], "confirmed");
    assert.deepEqual(seen[0], [deriveIntegratorPdas(TEST_PROGRAM_ID, integ).platformConfig, "confirmed"]);
    // tx1 confirmed against its own blockhash
    assert.equal(events[0][1].blockhash, t1.message.recentBlockhash);
    assert.ok(sigOk(t1, 0));
    assert.equal(t2.message.header.numRequiredSignatures, 2);
    assert.ok(sigOk(t2, 0) && sigOk(t2, 1), "wallet and mint signatures cover the re-stamped message");
    assert.equal(t2.message.staticAccountKeys[1].toBase58(), out.mint);
  }));

test("v1.0.1 withFreshBlockhash changes only the 32 blockhash bytes; allowlist result identical; recheck refuses tampering", () =>
  withApi("split", async (_api, c) => {
    const integ = newAddr();
    const prep = await c.prepareLaunch({ creator: newAddr(), name: "S", symbol: "S", uri: "https://x/s.json", integrator: integ });
    const bh = Keypair.generate().publicKey.toBase58();
    for (const [i, tx] of prep.txs.entries()) {
      const f = withFreshBlockhash(tx, bh);
      const a = tx.message.serialize(), b = f.message.serialize(), off = blockhashOffset(tx);
      assert.equal(a.length, b.length);
      for (let k = 0; k < a.length; k++) if (k < off || k >= off + 32) assert.equal(a[k], b[k]);
      assert.equal(f.message.recentBlockhash, bh);
      assert.ok(f.signatures.every((s) => s.every((x) => x === 0)), "signatures cleared");
      assert.deepEqual(prep.recheck(i, f).matched, prep.policy[i].matched);
    }
    // tamper one instruction data byte of the launch tx -> refused by recheck
    const f = withFreshBlockhash(prep.txs[1], bh);
    const ix = f.message.compiledInstructions.find((x) => x.data.length > 8);
    ix.data[ix.data.length - 1] ^= 1;
    assert.throws(() => prep.recheck(1, f), /not allowed|changed|differs/);
    assert.throws(() => withFreshBlockhash(prep.txs[0], "not-a-blockhash"));
  }));

test("v1.0.1 split launch: registered config never visible -> stops before tx2; missing getLatestBlockhash -> nothing sent", () =>
  withApi("split", async (_api, c) => {
    const conn = fakeConnection();
    conn.getAccountInfo = async () => null;
    await assert.rejects(c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: newAddr() }, Keypair.generate(), conn, { sleep: async () => {}, visibleTimeoutMs: 3000, pollMs: 1000 }), /not visible.*stopped before sending the next tx/);
    assert.equal(conn.sent.length, 1);
    const conn2 = fakeConnection();
    delete conn2.getLatestBlockhash;
    await assert.rejects(c.launch({ name: "S", symbol: "S", uri: "https://x/s.json", integrator: newAddr() }, Keypair.generate(), conn2), /getLatestBlockhash/);
    assert.equal(conn2.sent.length, 0);
  }));

test("v1.0.1 single-tx launch does not need getLatestBlockhash (unchanged path)", () =>
  withApi("good", async (_api, c) => {
    const conn = fakeConnection();
    delete conn.getLatestBlockhash;
    delete conn.confirmTransaction;
    const out = await c.launch({ name: "A", symbol: "A", uri: "https://x/a.json" }, Keypair.generate(), conn);
    assert.equal(out.signatures.length, 1);
  }));
