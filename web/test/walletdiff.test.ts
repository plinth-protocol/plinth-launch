// Wallet-change classifier (src/walletdiff.ts) on synthetic wallet-signed transactions
// (test/synthetic_wallet_txs.ts: fixed test seeds, same shapes as real Phantom / Solflare edits).
// The message PLINTH handed to the wallet is rebuilt from each: drop ComputeBudget + Lighthouse,
// put the API's ComputeBudget back in front (launch/register: limit 400000 then price; claim:
// price only, api/src/builder.ts).
// Run: node --test test/walletdiff.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
  type VersionedMessage,
} from "@solana/web3.js";
import { PlinthClient } from "@plinth-protocol/launch";
import { classifyWalletChange, priorityFeeLamports, decodeInstructions, WalletChangeRefused, COMPUTE_BUDGET_PROGRAM, LIGHTHOUSE_PROGRAM } from "../src/walletdiff.ts";
import { sendPrepared, type RpcLike } from "../src/send.ts";
import { startFakeApi } from "../../sdk/ts/test/fake_api.mjs";
import { SYNTHETIC, apiComputeBudget, type Kind } from "./synthetic_wallet_txs.ts";

const V = SYNTHETIC;
const CB = new PublicKey(COMPUTE_BUDGET_PROGRAM);
const LH = new PublicKey(LIGHTHOUSE_PROGRAM);
const PLINTH = new PublicKey("EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ");


const signedMsg = (b64: string) => VersionedTransaction.deserialize(Buffer.from(b64, "base64")).message;
const ixsOf = (m: VersionedMessage) => TransactionMessage.decompile(m).instructions;
const compile = (payer: PublicKey, blockhash: string, ixs: TransactionInstruction[]) =>
  new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message();
const apiCb = (kind: string) => apiComputeBudget(kind as Kind);
/** what PLINTH gave the wallet, rebuilt from what the wallet signed */
function freshFrom(m: VersionedMessage, kind: string): VersionedMessage {
  const core = ixsOf(m).filter((ix) => !ix.programId.equals(CB) && !ix.programId.equals(LH));
  return compile(m.staticAccountKeys[0], m.recentBlockhash, [...apiCb(kind), ...core]);
}

test("9 synthetic wallet-signed txs (Phantom 6, Solflare 3): all benign, Lighthouse counted, our instructions unchanged", () => {
  const seen = { Phantom: 0, Solflare: 0, lighthouse: 0 };
  assert.equal(Object.keys(V.txs).length, 9);
  for (const [sig, v] of Object.entries(V.txs)) {
    const c = v;
    const signed = signedMsg(v.tx);
    const fresh = freshFrom(signed, c.kind);
    assert.notDeepEqual(Buffer.from(fresh.serialize()), Buffer.from(signed.serialize()), `${sig.slice(0, 8)} differs`);
    const d = classifyWalletChange(fresh, signed);
    assert.equal(d.kind, "benign", `${sig.slice(0, 8)}: ${JSON.stringify(d)}`);
    if (d.kind !== "benign") continue;
    const lhNote = d.notes.find((n) => n.includes("Lighthouse"));
    assert.equal(Boolean(lhNote), c.lighthouse > 0, sig.slice(0, 8));
    if (c.lighthouse) assert.match(lhNote!, new RegExp(`added ${c.lighthouse} Lighthouse`));
    assert.ok(d.notes.some((n) => /priority fee|compute budget/.test(n)), sig.slice(0, 8));
    seen[c.wallet]++;
    seen.lighthouse += decodeInstructions(signed).filter((x) => x.program === LIGHTHOUSE_PROGRAM).length;
  }
  assert.deepEqual(seen, { Phantom: 6, Solflare: 3, lighthouse: 3 });
});

test("Solflare moves ComputeBudget to the end (launch SF-lch-1): benign, no Lighthouse note", () => {
  const signed = signedMsg(V.txs["SF-lch-1"].tx);
  const progs = decodeInstructions(signed).map((x) => x.program);
  assert.equal(progs[progs.length - 1], COMPUTE_BUDGET_PROGRAM);
  assert.equal(signed.header.numRequiredSignatures, 2, "payer + mint");
  const d = classifyWalletChange(freshFrom(signed, "launch"), signed);
  assert.equal(d.kind, "benign");
});

test("identical message -> identical; blockhash re-stamp only -> benign", () => {
  const signed = signedMsg(V.txs["PH-clm-3"].tx);
  assert.deepEqual(classifyWalletChange(signed, signed), { kind: "identical" });
  const other = compile(signed.staticAccountKeys[0], Keypair.generate().publicKey.toBase58(), ixsOf(signed));
  const d = classifyWalletChange(signed, other);
  assert.equal(d.kind, "benign");
  assert.ok(d.kind === "benign" && d.notes.some((n) => n.includes("blockhash")));
});

test("priority fee from ComputeBudget (Phantom claim: price 375000 µL x limit 200000 = 75000 lamports)", () => {
  const signed = signedMsg(V.txs["PH-clm-3"].tx);
  assert.equal(priorityFeeLamports(decodeInstructions(signed)), 75_000n);
  // no SetComputeUnitLimit: 200k per non-CB instruction
  const one = compile(signed.staticAccountKeys[0], signed.recentBlockhash, [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }), ...ixsOf(signed).filter((i) => !i.programId.equals(CB))]);
  assert.equal(priorityFeeLamports(decodeInstructions(one)), 200_000n);
});

// ---- dangerous changes, derived from the Solflare-style claim (SF-clm-1) ----
const base = signedMsg(V.txs["SF-clm-1"].tx);
const payer = base.staticAccountKeys[0];
const fresh = freshFrom(base, "claim");
const freshIxs = () => ixsOf(fresh);
const attacker = Keypair.generate().publicKey;
const mutate = (f: (ixs: TransactionInstruction[]) => TransactionInstruction[], p = payer) => compile(p, fresh.recentBlockhash, f(freshIxs()));
const lighthouseLike = (program: PublicKey) => new TransactionInstruction({ programId: program, keys: [{ pubkey: payer, isSigner: false, isWritable: false }], data: Buffer.from("06050300963cf80000000000", "hex") });

const DANGER: [string, () => VersionedMessage, RegExp][] = [
  ["System transfer to someone else added", () => mutate((ixs) => [...ixs, SystemProgram.transfer({ fromPubkey: payer, toPubkey: attacker, lamports: 1 })]), /not built by PLINTH.*11111111111111111111111111111111/],
  ["our instruction data changed (one byte appended)", () => mutate((ixs) => ixs.map((ix) => (ix.programId.equals(PLINTH) ? new TransactionInstruction({ ...ix, data: Buffer.from([...ix.data.subarray(0, ix.data.length), 9]) }) : ix))), /not built by PLINTH|changed/],
  ["one account of our instruction replaced", () => mutate((ixs) => ixs.map((ix) => (ix.programId.equals(PLINTH) ? new TransactionInstruction({ ...ix, keys: ix.keys.map((k, i) => (i === 3 ? { ...k, pubkey: attacker } : k)) }) : ix))), /changed|not built/],
  ["read-only account of our instruction made writable", () => mutate((ixs) => ixs.map((ix) => (ix.programId.equals(PLINTH) ? new TransactionInstruction({ ...ix, keys: ix.keys.map((k) => (!k.isWritable && !k.isSigner ? { ...k, isWritable: true } : k)) }) : ix))), /changed|not built/],
  ["our instruction removed", () => mutate((ixs) => ixs.filter((ix) => !ix.programId.equals(PLINTH))), /removed, reordered or changed/],
  ["fee payer swapped", () => mutate((ixs) => ixs, attacker), /fee payer changed/],
  ["extra signer added", () => mutate((ixs) => [...ixs, new TransactionInstruction({ programId: LH, keys: [{ pubkey: attacker, isSigner: true, isWritable: false }], data: Buffer.alloc(1) })]), /signers changed/],
  ["fake Lighthouse (different program ID) added", () => mutate((ixs) => [...ixs, lighthouseLike(Keypair.generate().publicKey)]), /not built by PLINTH/],
  ["Memo instruction added", () => mutate((ixs) => [...ixs, new TransactionInstruction({ programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("hi") })]), /not built by PLINTH/],
];

test("dangerous wallet changes -> danger (9 cases)", () => {
  for (const [name, make, re] of DANGER) {
    const d = classifyWalletChange(fresh, make());
    assert.equal(d.kind, "danger", name);
    assert.match(d.kind === "danger" ? d.reasons.join("; ") : "", re, name);
  }
  // control: the real Lighthouse program with the same shape is benign
  assert.equal(classifyWalletChange(fresh, mutate((ixs) => [...ixs, lighthouseLike(LH)])).kind, "benign");
});

test("reordering our instructions (Phantom-style launch PH-lch-1, 7 core instructions) -> danger", () => {
  const s = signedMsg(V.txs["PH-lch-1"].tx);
  const f = freshFrom(s, "launch");
  const ixs = ixsOf(f);
  const swapped = [...ixs];
  [swapped[3], swapped[4]] = [swapped[4], swapped[3]]; // two ATA creates swapped
  assert.equal(classifyWalletChange(f, compile(s.staticAccountKeys[0], s.recentBlockhash, swapped)).kind, "danger");
});

// ---- integration: src/send.ts stops before the mint key signs and before sending ----
function fakeRpc() {
  const sent: VersionedTransaction[] = [];
  let h = 100;
  const rpc: RpcLike = {
    async getLatestBlockhash() {
      return { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: h + 150 };
    },
    async sendRawTransaction(raw) {
      sent.push(VersionedTransaction.deserialize(raw));
      return `S${sent.length}`;
    },
    async getSignatureStatuses() {
      h += 10;
      return { value: [{ err: null, confirmationStatus: "confirmed" }] };
    },
    async getBlockHeight() {
      return h;
    },
    async getAccountInfo() {
      return { lamports: 1 };
    },
  };
  return { rpc, sent };
}
/** a wallet that re-compiles the message with `edit` and signs it with kp */
const editingWallet = (kp: Keypair, edit: (ixs: TransactionInstruction[], p: PublicKey) => TransactionInstruction[]) => async (bytes: Uint8Array) => {
  const tx = VersionedTransaction.deserialize(bytes);
  const m = tx.message;
  const nm = compile(m.staticAccountKeys[0], m.recentBlockhash, edit(ixsOf(m), m.staticAccountKeys[0]));
  const out = new VersionedTransaction(nm);
  out.sign([kp]);
  return out.serialize();
};

async function withApi<T>(fn: (c: PlinthClient) => Promise<T>): Promise<T> {
  const api = await startFakeApi({ mode: "good" });
  try {
    return await fn(new PlinthClient({ baseUrl: api.url }));
  } finally {
    await api.close();
  }
}

test("send: Solflare-style edit (ComputeBudget to the end + Lighthouse) is sent with a grey note", () =>
  withApi(async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), name: "A", symbol: "A", uri: "https://x/a.json" });
    const { rpc, sent } = fakeRpc();
    const wallet = editingWallet(kp, (ixs, p) => [
      ...ixs.filter((i) => !i.programId.equals(CB)),
      ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
      new TransactionInstruction({ programId: LH, keys: [{ pubkey: p, isSigner: false, isWritable: false }], data: Buffer.from("0605030077421702", "hex") }),
    ]);
    const r = await sendPrepared(prep, { rpc, signBytes: wallet, payer: kp.publicKey.toBase58(), sleep: async () => {} });
    assert.equal(sent.length, prep.txs.length);
    assert.equal(r.walletDiffs.length, prep.txs.length);
    assert.ok(r.walletDiffs.every((d) => d.kind === "benign"));
    assert.ok(r.walletDiffs.some((d) => d.kind === "benign" && d.notes.some((n) => n.includes("Lighthouse"))));
  }));

test("send: wallet that adds a System transfer -> WalletChangeRefused, nothing sent, mint never signed", () =>
  withApi(async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), name: "A", symbol: "A", uri: "https://x/a.json" });
    const { rpc, sent } = fakeRpc();
    let returned: VersionedTransaction | null = null;
    const inner = editingWallet(kp, (ixs, p) => [...ixs, SystemProgram.transfer({ fromPubkey: p, toPubkey: attacker, lamports: 5_000_000 })]);
    const wallet = async (b: Uint8Array) => {
      const out = await inner(b);
      returned = VersionedTransaction.deserialize(out);
      return out;
    };
    const err = await sendPrepared(prep, { rpc, signBytes: wallet, payer: kp.publicKey.toBase58(), sleep: async () => {} }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof WalletChangeRefused, String(err));
    assert.match(err.message, /STOPPED - nothing was sent/);
    assert.equal(sent.length, 0);
    // the mint signature slot of the tx the wallet returned is still empty (we did not sign it)
    const r = returned as unknown as VersionedTransaction;
    const mintIdx = r.message.staticAccountKeys.findIndex((k) => k.equals(prep.mintKeypair!.publicKey));
    assert.ok(mintIdx > 0 && r.signatures[mintIdx].every((x) => x === 0));
  }));
