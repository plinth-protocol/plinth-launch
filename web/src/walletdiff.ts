// v1.0.2: classify what the wallet changed in a transaction it signed.
// Compares the message we handed to the wallet ("fresh") with the message it returned ("signed")
// at the decompiled-instruction level (program, account metas with signer/writable flags, data).
//
//   identical  -> no message change
//   benign     -> ONLY (i) ComputeBudget instructions changed value/position/count, and/or
//                 (ii) Lighthouse assertion instructions were added, and/or (iii) the wallet
//                 re-stamped the blockhash. Every other instruction is byte-identical and in the
//                 same relative order; fee payer and signer set unchanged. -> small grey note.
//   danger     -> anything else (one of our instructions changed, another program's instruction
//                 added/removed, fee payer or signer set changed, ...). -> red warning, NOT sent.
//
// Real cases measured on mainnet (day 16 smoke, test/vectors/mainnet_smoke_txs.json):
//   Phantom  : ComputeBudget values changed (and a SetComputeUnitLimit added on claim txs).
//   Solflare : ComputeBudget moved to the end + 1-2 Lighthouse assertion instructions added.
import { VersionedMessage } from "@solana/web3.js";

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
export const LIGHTHOUSE_PROGRAM = "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95";

export interface DecodedIx {
  program: string;
  /** "key|S|W" with S/W = signer/writable flags as seen by the runtime ("-" when not set) */
  accounts: string[];
  dataHex: string;
}

export type WalletDiff =
  | { kind: "identical" }
  | { kind: "benign"; notes: string[] }
  | { kind: "danger"; reasons: string[] };

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Account list as the runtime sees it: static keys, then lookup-table writable, then readonly. */
function accountTable(m: VersionedMessage): { key: string; signer: boolean; writable: boolean }[] {
  const h = m.header;
  const st = m.staticAccountKeys.map((k) => k.toBase58());
  const nSig = h.numRequiredSignatures;
  const out = st.map((key, i) => ({
    key,
    signer: i < nSig,
    writable: i < nSig ? i < nSig - h.numReadonlySignedAccounts : i < st.length - h.numReadonlyUnsignedAccounts,
  }));
  // Lookup-table entries cannot be resolved offline; they are compared symbolically
  // (table address + index), so the same table entry on both sides compares equal.
  for (const l of m.addressTableLookups) for (const i of l.writableIndexes) out.push({ key: `lut:${l.accountKey.toBase58()}:${i}`, signer: false, writable: true });
  for (const l of m.addressTableLookups) for (const i of l.readonlyIndexes) out.push({ key: `lut:${l.accountKey.toBase58()}:${i}`, signer: false, writable: false });
  return out;
}

export function decodeInstructions(m: VersionedMessage): DecodedIx[] {
  const t = accountTable(m);
  return m.compiledInstructions.map((ix) => ({
    program: t[ix.programIdIndex]?.key ?? `?${ix.programIdIndex}`,
    accounts: ix.accountKeyIndexes.map((i) => {
      const a = t[i];
      return a ? `${a.key}|${a.signer ? "S" : "-"}|${a.writable ? "W" : "-"}` : `?${i}`;
    }),
    dataHex: hex(ix.data),
  }));
}

const same = (a: DecodedIx, b: DecodedIx) =>
  a.program === b.program && a.dataHex === b.dataHex && a.accounts.length === b.accounts.length && a.accounts.every((x, i) => x === b.accounts[i]);

const u32le = (h: string, off: number) => parseInt(h.slice(off * 2 + 6, off * 2 + 8) + h.slice(off * 2 + 4, off * 2 + 6) + h.slice(off * 2 + 2, off * 2 + 4) + h.slice(off * 2, off * 2 + 2), 16);
function u64le(h: string, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(parseInt(h.slice((off + i) * 2, (off + i) * 2 + 2), 16));
  return v;
}

/** Priority fee in lamports implied by the ComputeBudget instructions (limit defaults per runtime rules). */
export function priorityFeeLamports(ixs: DecodedIx[]): bigint {
  let price = 0n;
  let limit: number | null = null;
  for (const ix of ixs) {
    if (ix.program !== COMPUTE_BUDGET_PROGRAM) continue;
    const d = ix.dataHex;
    if (d.startsWith("02") && d.length >= 10) limit = u32le(d, 1);
    if (d.startsWith("03") && d.length >= 18) price = u64le(d, 1);
  }
  const nonCb = ixs.filter((x) => x.program !== COMPUTE_BUDGET_PROGRAM).length;
  const units = BigInt(Math.min(limit ?? 200_000 * nonCb, 1_400_000));
  return (price * units + 999_999n) / 1_000_000n;
}

const sol = (l: bigint) => `${(Number(l) / 1e9).toFixed(6)} SOL`;

export function classifyWalletChange(freshMsg: VersionedMessage, signedMsg: VersionedMessage): WalletDiff {
  const a = freshMsg.serialize();
  const b = signedMsg.serialize();
  if (a.length === b.length && a.every((x, i) => x === b[i])) return { kind: "identical" };

  const reasons: string[] = [];
  const notes: string[] = [];
  const fa = freshMsg.staticAccountKeys[0]?.toBase58();
  const fb = signedMsg.staticAccountKeys[0]?.toBase58();
  if (fa !== fb) reasons.push(`fee payer changed (${fa} -> ${fb})`);
  if (freshMsg.version !== signedMsg.version) reasons.push(`message version changed (${freshMsg.version} -> ${signedMsg.version})`);
  const signers = (m: VersionedMessage) => m.staticAccountKeys.slice(0, m.header.numRequiredSignatures).map((k) => k.toBase58()).sort().join(",");
  if (signers(freshMsg) !== signers(signedMsg)) reasons.push("set of required signers changed");

  const A = decodeInstructions(freshMsg);
  const B = decodeInstructions(signedMsg);
  const coreA = A.filter((x) => x.program !== COMPUTE_BUDGET_PROGRAM);
  const coreB = B.filter((x) => x.program !== COMPUTE_BUDGET_PROGRAM && x.program !== LIGHTHOUSE_PROGRAM);
  if (coreA.length !== coreB.length || !coreA.every((x, i) => same(x, coreB[i]))) {
    const foreign = [...new Set(coreB.filter((x) => !coreA.some((y) => same(x, y))).map((x) => x.program))];
    reasons.push(
      foreign.length
        ? `instructions not built by PLINTH were added or ours were changed (programs: ${foreign.join(", ")})`
        : "our instructions were removed, reordered or changed",
    );
  }
  if (reasons.length) return { kind: "danger", reasons };

  const cbA = A.filter((x) => x.program === COMPUTE_BUDGET_PROGRAM);
  const cbB = B.filter((x) => x.program === COMPUTE_BUDGET_PROGRAM);
  const cbSame = cbA.length === cbB.length && cbA.every((x, i) => same(x, cbB[i]));
  const posSame = A.map((x) => x.program === COMPUTE_BUDGET_PROGRAM).join() === B.filter((x) => x.program !== LIGHTHOUSE_PROGRAM).map((x) => x.program === COMPUTE_BUDGET_PROGRAM).join();
  if (!cbSame) {
    const pa = priorityFeeLamports(A);
    const pb = priorityFeeLamports(B);
    notes.push(pa === pb ? "Your wallet adjusted the compute budget settings." : `Your wallet set the priority fee to about ${sol(pb)} (PLINTH suggested ${sol(pa)}).`);
  } else if (!posSame) notes.push("Your wallet moved the compute budget instructions.");
  const nLh = B.filter((x) => x.program === LIGHTHOUSE_PROGRAM).length;
  if (nLh) notes.push(`Your wallet added ${nLh} Lighthouse guard assertion${nLh > 1 ? "s" : ""} (it makes the transaction fail if balances differ from its preview).`);
  if (freshMsg.recentBlockhash !== signedMsg.recentBlockhash) notes.push("Your wallet replaced the recent blockhash.");
  if (!notes.length) notes.push("Your wallet re-encoded the transaction; all instructions are unchanged.");
  return { kind: "benign", notes };
}

/** Thrown before sending when the wallet changed the transaction beyond the benign cases. */
export class WalletChangeRefused extends Error {
  readonly reasons: string[];
  readonly txIndex: number;
  constructor(txIndex: number, total: number, reasons: string[]) {
    super(
      `STOPPED - nothing was sent for transaction ${txIndex + 1}/${total}. Your wallet changed the transaction in a way PLINTH does not accept: ${reasons.join("; ")}. ` +
        `Do not approve it again from this wallet; reload the page and check your wallet extension.`,
    );
    this.name = "WalletChangeRefused";
    this.reasons = reasons;
    this.txIndex = txIndex;
  }
}
