// v1.0.1: browser send path (src/send.ts) with a fake RPC and a fake wallet.
// Run: node --test test/send.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { PlinthClient, deriveIntegratorPdas } from "@plinth-protocol/launch";
import { sendPrepared, type RpcLike } from "../src/send.ts";
// independent fake API of the SDK tests (real builder shapes + split mode)
import { startFakeApi, TEST_PROGRAM_ID } from "../../sdk/ts/test/fake_api.mjs";

const SOL = "So11111111111111111111111111111111111111112";
const newAddr = () => Keypair.generate().publicKey.toBase58();
const bhN = (n: number) => Keypair.fromSeed(new Uint8Array(32).fill(n)).publicKey.toBase58();
const sigOk = (tx: VersionedTransaction, i: number) => ed25519.verify(tx.signatures[i], tx.message.serialize(), tx.message.staticAccountKeys[i].toBytes());

type Ev = [string, ...unknown[]];
function fakeRpc(opts: { pendingPolls?: number; visibleAfter?: number; heightStart?: number; never?: boolean } = {}) {
  const ev: Ev[] = [];
  const sent: VersionedTransaction[] = [];
  let bhCount = 0;
  let height = opts.heightStart ?? 100;
  const polls: Record<string, number> = {};
  let acct = 0;
  const rpc: RpcLike = {
    async getLatestBlockhash(c) {
      bhCount++;
      ev.push(["blockhash", c, bhN(40 + bhCount)]);
      return { blockhash: bhN(40 + bhCount), lastValidBlockHeight: height + 150 };
    },
    async sendRawTransaction(raw, o) {
      const tx = VersionedTransaction.deserialize(raw);
      sent.push(tx);
      const sig = `S${sent.length}`;
      ev.push(["send", sig, o.preflightCommitment]);
      return sig;
    },
    async getSignatureStatuses([sig]) {
      polls[sig] = (polls[sig] ?? 0) + 1;
      height += 10; // chain advances while we wait
      if (opts.never) return { value: [null] };
      const done = polls[sig] > (opts.pendingPolls ?? 0);
      if (done) ev.push(["confirmed", sig]);
      return { value: [done ? { err: null, confirmationStatus: "confirmed" } : null] };
    },
    async getBlockHeight() {
      return height;
    },
    async getAccountInfo(pk, c) {
      acct++;
      ev.push(["account", pk.toBase58(), c]);
      return acct > (opts.visibleAfter ?? 0) ? { lamports: 1 } : null;
    },
  };
  return { rpc, ev, sent };
}

function fakeWallet(kp: Keypair, ev: Ev[]) {
  return async (bytes: Uint8Array) => {
    const tx = VersionedTransaction.deserialize(bytes);
    ev.push(["wallet", tx.message.recentBlockhash]);
    tx.sign([kp]);
    return tx.serialize();
  };
}

async function withApi<T>(mode: string, fn: (c: PlinthClient) => Promise<T>): Promise<T> {
  const api = await startFakeApi({ mode });
  try {
    return await fn(new PlinthClient({ baseUrl: api.url }));
  } finally {
    await api.close();
  }
}

test("split launch: slow tx1 confirmation -> config visibility wait -> fresh blockhash for tx2 -> wallet + mint sign the fresh message", () =>
  withApi("split", async (c) => {
    const kp = Keypair.generate();
    const integ = newAddr();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), integrator: integ, name: "S", symbol: "S", uri: "https://x/s.json" });
    assert.equal(prep.txs.length, 2);
    const { rpc, ev, sent } = fakeRpc({ pendingPolls: 8, visibleAfter: 2 });
    const r = await sendPrepared(prep, { rpc, signBytes: fakeWallet(kp, ev), payer: kp.publicKey.toBase58(), sleep: async () => {} });
    assert.equal(sent.length, 2);
    const kinds = ev.map((e) => e[0]);
    // tx1: blockhash -> wallet -> send -> (8 pending polls) confirmed; then account polls until visible; then tx2 blockhash -> wallet -> send
    const iConf1 = kinds.indexOf("confirmed");
    const accIdx = kinds.map((k, i) => (k === "account" ? i : -1)).filter((i) => i >= 0);
    const bhIdx = kinds.map((k, i) => (k === "blockhash" ? i : -1)).filter((i) => i >= 0);
    assert.equal(bhIdx.length, 2);
    assert.ok(iConf1 < accIdx[0] && accIdx[accIdx.length - 1] < bhIdx[1], JSON.stringify(kinds));
    assert.equal(accIdx.length, 3, "visible on the 3rd poll");
    assert.equal(ev[accIdx[0]][1], deriveIntegratorPdas(TEST_PROGRAM_ID, integ).platformConfig);
    assert.equal(ev[accIdx[0]][2], "confirmed");
    // the wallet saw tx2 with the blockhash fetched after tx1 confirmed
    const tx2Bh = ev[bhIdx[1]][2];
    assert.equal(sent[1].message.recentBlockhash, tx2Bh);
    assert.notEqual(sent[0].message.recentBlockhash, tx2Bh);
    assert.equal(ev.filter((e) => e[0] === "wallet")[1][1], tx2Bh);
    assert.ok(sigOk(sent[0], 0));
    assert.ok(sigOk(sent[1], 0) && sigOk(sent[1], 1), "wallet and mint signatures over the fresh message");
    assert.equal(sent[1].message.staticAccountKeys[1].toBase58(), prep.mintKeypair!.publicKey.toBase58());
    // instructions identical to the verified ones (only the blockhash differs)
    assert.deepEqual(prep.recheck(1, sent[1]).matched, prep.policy[1].matched);
    assert.deepEqual(r.walletModified, [false, false]);
    assert.ok(ev.filter((e) => e[0] === "send").every((e) => e[2] === "confirmed"));
  }));

test("tx1 never confirms: stops at its own blockhash expiry, tx2 is not sent", () =>
  withApi("split", async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), integrator: newAddr(), name: "S", symbol: "S", uri: "https://x/s.json" });
    const { rpc, ev, sent } = fakeRpc({ never: true });
    await assert.rejects(
      sendPrepared(prep, { rpc, signBytes: fakeWallet(kp, ev), payer: kp.publicKey.toBase58(), sleep: async () => {} }),
      /not confirmed before its blockhash expired.*next transaction was not sent/,
    );
    assert.equal(sent.length, 1);
  }));

test("register confirmed but config never visible: stops before tx2", () =>
  withApi("split", async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), integrator: newAddr(), name: "S", symbol: "S", uri: "https://x/s.json" });
    const { rpc, ev, sent } = fakeRpc({ visibleAfter: 1e9 });
    await assert.rejects(
      sendPrepared(prep, { rpc, signBytes: fakeWallet(kp, ev), payer: kp.publicKey.toBase58(), sleep: async () => {}, visibleTimeoutMs: 3000 }),
      /not visible yet.*Stopped before the next one/,
    );
    assert.equal(sent.length, 1);
  }));

test("wallet that swaps the fee payer is refused before sending", () =>
  withApi("good", async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareLaunch({ creator: kp.publicKey.toBase58(), name: "A", symbol: "A", uri: "https://x/a.json" });
    const { rpc, sent } = fakeRpc();
    const evil = async () => {
      const other = await c.prepareLaunch({ creator: newAddr(), name: "A", symbol: "A", uri: "https://x/a.json" });
      return other.txs[0].serialize();
    };
    await assert.rejects(sendPrepared(prep, { rpc, signBytes: evil, payer: kp.publicKey.toBase58(), sleep: async () => {} }), /fee payer/);
    assert.equal(sent.length, 0);
  }));

test("#claim path: claim_curve prepared by the SDK, re-stamped, allowlist re-checked, signed, confirmed", () =>
  withApi("good", async (c) => {
    const kp = Keypair.generate();
    const prep = await c.prepareClaim({ payer: kp.publicKey.toBase58(), integrator: newAddr(), kind: "curve", quoteMint: SOL });
    assert.deepEqual(prep.policy[0].matched, ["plinth_split.claim_curve"]);
    const { rpc, ev, sent } = fakeRpc({ pendingPolls: 2 });
    const r = await sendPrepared(prep, { rpc, signBytes: fakeWallet(kp, ev), payer: kp.publicKey.toBase58(), sleep: async () => {} });
    assert.equal(r.signatures.length, 1);
    assert.equal(sent[0].message.recentBlockhash, ev.find((e) => e[0] === "blockhash")![2]);
    assert.ok(sigOk(sent[0], 0));
    assert.deepEqual(prep.recheck(0, sent[0]).matched, ["plinth_split.claim_curve"]);
    assert.ok(new PublicKey(sent[0].message.staticAccountKeys[0]).equals(kp.publicKey));
  }));
