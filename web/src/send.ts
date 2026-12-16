// v1.0.1: sign-and-send for SDK-prepared transactions (launch, split launch, claim) in the browser.
// Every tx is re-stamped with a blockhash fetched right before the wallet popup (only the 32
// blockhash bytes change, proven by the SDK's withFreshBlockhash), re-checked against the SDK's
// instruction allowlist (prep.recheck), signed by the wallet, then by the local mint key (launch
// only), sent, and confirmed against its OWN blockhash / lastValidBlockHeight by polling
// (no websocket). Before a later tx is sent, accounts created by the earlier tx (prep.waitBefore)
// must be visible at 'confirmed'.
// v1.0.2: the message the wallet returns is classified (src/walletdiff.ts). Benign changes
// (ComputeBudget values/position, Lighthouse assertions, blockhash re-stamp) only produce a grey
// note; any other change throws WalletChangeRefused BEFORE the mint key signs and before sending.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import { withFreshBlockhash, type PreparedTx } from "@plinth-protocol/launch";
import { classifyWalletChange, WalletChangeRefused, type WalletDiff } from "./walletdiff.ts";

type SigStatus = { err: unknown; confirmationStatus?: string | null } | null;

export interface RpcLike {
  getLatestBlockhash(commitment: "confirmed"): Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  sendRawTransaction(raw: Uint8Array, opts: { maxRetries?: number; preflightCommitment?: "confirmed"; skipPreflight?: boolean }): Promise<string>;
  getSignatureStatuses(sigs: string[]): Promise<{ value: SigStatus[] }>;
  getBlockHeight(commitment: "confirmed"): Promise<number>;
  getAccountInfo(key: PublicKey, commitment: "confirmed"): Promise<unknown | null>;
}

export interface SendDeps {
  rpc: RpcLike;
  /** wallet: serialized unsigned tx -> serialized signed tx */
  signBytes(tx: Uint8Array): Promise<Uint8Array>;
  /** connected wallet address = fee payer */
  payer: string;
  status?: (s: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  visibleTimeoutMs?: number;
  /** only used when the wallet replaced the blockhash (its lastValidBlockHeight is then unknown) */
  confirmTimeoutMs?: number;
}

export interface SendResult {
  signatures: string[];
  /** per tx: did the wallet return a different message than the one it was given (e.g. added instructions)? */
  walletModified: boolean[];
  /** per tx: identical / benign (with notes) — a dangerous change never reaches this list (it throws) */
  walletDiffs: WalletDiff[];
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export async function sendPrepared(prep: PreparedTx, d: SendDeps): Promise<SendResult> {
  const sleep = d.sleep ?? wait;
  const poll = d.pollMs ?? 1500;
  const status = d.status ?? (() => {});
  const n = prep.txs.length;
  const out: SendResult = { signatures: [], walletModified: [], walletDiffs: [] };
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    for (const k of prep.waitBefore?.[i] ?? []) {
      status(`Waiting until the previous transaction's account ${k.slice(0, 6)}… is visible (${i + 1}/${n})…`);
      await waitVisible(d.rpc, k, d.visibleTimeoutMs ?? 20000, 1000, sleep);
    }
    const bh = await d.rpc.getLatestBlockhash("confirmed");
    const fresh = withFreshBlockhash(prep.txs[i], bh.blockhash);
    prep.recheck(i, fresh); // the same instruction allowlist, after the blockhash change
    status(`Waiting for your wallet (${i + 1}/${n})…`);
    const signedBytes = await d.signBytes(fresh.serialize());
    const tx = VersionedTransaction.deserialize(signedBytes);
    if (tx.message.staticAccountKeys[0].toBase58() !== d.payer) throw new Error("Wallet changed the fee payer; refused.");
    const diff = classifyWalletChange(fresh.message, tx.message);
    if (diff.kind === "danger") throw new WalletChangeRefused(i, n, diff.reasons);
    out.walletDiffs.push(diff);
    out.walletModified.push(!eq(tx.message.serialize(), fresh.message.serialize()));
    // Wallet signs first (it may add guard instructions), then the locally generated mint key.
    if (last && prep.mintKeypair) tx.sign([prep.mintKeypair]);
    const nReq = tx.message.header.numRequiredSignatures;
    for (let s = 0; s < nReq; s++) {
      if (tx.signatures[s].every((b) => b === 0)) throw new Error(`Missing signature for ${tx.message.staticAccountKeys[s].toBase58()}; refused.`);
    }
    const sig = await d.rpc.sendRawTransaction(tx.serialize(), { maxRetries: 3, preflightCommitment: "confirmed" });
    out.signatures.push(sig);
    status(`Sent ${i + 1}/${n}: ${sig}. Waiting for confirmation…`);
    const ownBh = tx.message.recentBlockhash;
    const lvbh = ownBh === bh.blockhash ? bh.lastValidBlockHeight : null;
    await confirm(d.rpc, sig, lvbh, d.confirmTimeoutMs ?? 90000, poll, sleep, `Transaction ${i + 1}/${n}`, last);
  }
  return out;
}

async function confirm(rpc: RpcLike, sig: string, lvbh: number | null, timeoutMs: number, poll: number, sleep: (ms: number) => Promise<void>, label: string, last: boolean): Promise<void> {
  const stop = last ? "" : " Stopped; the next transaction was not sent.";
  const check = async (): Promise<boolean> => {
    const st = (await rpc.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`${label} failed: ${JSON.stringify(st.err)} (${sig}).${stop}`);
    return st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized";
  };
  for (let waited = 0; ; waited += poll) {
    if (await check()) return;
    const expired = lvbh !== null ? (await rpc.getBlockHeight("confirmed")) > lvbh : waited >= timeoutMs;
    if (expired) {
      if (await check()) return; // landed in the last moment
      throw new Error(`${label} was not confirmed before its blockhash expired (${sig}). It did not land, so no fee was charged.${stop} You can build and sign again.`);
    }
    await sleep(poll);
  }
}

async function waitVisible(rpc: RpcLike, key: string, timeoutMs: number, poll: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const pk = new PublicKey(key);
  for (let waited = 0; ; waited += poll) {
    if (await rpc.getAccountInfo(pk, "confirmed")) return;
    if (waited >= timeoutMs) throw new Error(`Account ${key} created by the previous transaction is not visible yet after ${timeoutMs / 1000} s. The previous transaction is confirmed. Stopped before the next one; build again in a minute (it will need fewer transactions).`);
    await sleep(poll);
  }
}
