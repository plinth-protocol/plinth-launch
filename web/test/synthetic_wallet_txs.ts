// Synthetic wallet-signed transactions for the wallet-change classifier and the /rpc proxy tests.
// Every key is derived from a fixed test seed (no real wallet, mint or transaction). The shapes follow
// what real wallets do to a PLINTH transaction before signing it:
//   - Phantom-style: ComputeBudget values changed in place; on a claim it also adds SetComputeUnitLimit.
//   - Solflare-style: ComputeBudget instructions moved to the end, plus 0-2 Lighthouse assertions.
// Our own instructions (register / launch / claim) are left byte-for-byte unchanged, as in practice.
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";

export type Wallet = "Phantom" | "Solflare";
export type Kind = "register" | "launch" | "claim";
export interface SyntheticCase { wallet: Wallet; kind: Kind; lighthouse: number; tx: string; slot: number }

export const PLINTH_PROGRAM = new PublicKey("EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ");
const LIGHTHOUSE = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
const LAUNCHLAB = new PublicKey("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

export const seedKeypair = (label: string) =>
  Keypair.fromSeed(createHash("sha256").update(`plinth-synthetic-test:${label}`).digest());
const pk = (label: string) => seedKeypair(label).publicKey;
const m = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({ pubkey, isSigner, isWritable });

/** The ComputeBudget instructions PLINTH's API puts in front (launch/register: limit 400000 then price; claim: price only). */
export const apiComputeBudget = (kind: Kind) =>
  kind === "claim"
    ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 })]
    : [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 })];

/** Our instructions for each kind (synthetic accounts, real program IDs). */
function core(kind: Kind, n: number, payer: PublicKey, mint?: PublicKey): TransactionInstruction[] {
  const a = (s: string) => pk(`${kind}-${n}-${s}`);
  const register = new TransactionInstruction({
    programId: PLINTH_PROGRAM,
    keys: [m(payer, true, true), m(a("integrator"), false, false), m(a("state"), false, true), m(a("config"), false, true), m(a("vault"), false, false), m(LAUNCHLAB, false, false), m(SystemProgram.programId, false, false)],
    data: Buffer.from([0]),
  });
  if (kind === "register") return [register];
  if (kind === "claim") {
    return [new TransactionInstruction({
      programId: PLINTH_PROGRAM,
      keys: [m(payer, true, true), m(a("state"), false, false), m(a("config"), false, true), m(a("vault"), false, true), m(a("vaultAta"), false, true), m(a("integratorAta"), false, true), m(a("plinthAta"), false, true), m(a("quoteMint"), false, false), m(TOKEN_PROGRAM, false, false), m(LAUNCHLAB, false, false)],
      data: Buffer.from([1]),
    })];
  }
  const ataCreate = (owner: PublicKey, tokenMint: PublicKey, ata: PublicKey) => new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [m(payer, true, true), m(ata, false, true), m(owner, false, false), m(tokenMint, false, false), m(SystemProgram.programId, false, false), m(TOKEN_PROGRAM, false, false)],
    data: Buffer.from([1]),
  });
  return [
    register,
    ataCreate(a("vault"), a("quoteMint"), a("vaultQuoteAta")),
    ataCreate(payer, mint!, a("creatorBaseAta")),
    new TransactionInstruction({
      programId: LAUNCHLAB,
      keys: [m(payer, true, true), m(mint!, true, true), m(a("pool"), false, true), m(a("config"), false, false), m(a("globalConfig"), false, false), m(a("baseVault"), false, true), m(a("quoteVault"), false, true), m(a("metadata"), false, true), m(TOKEN_PROGRAM, false, false), m(SystemProgram.programId, false, false)],
      data: Buffer.from([67, 153, 175, 39, 218, 16, 38, 32, 6, 0, 0, 0, 83, 89, 78, 84, 72, 49]),
    }),
    SystemProgram.transfer({ fromPubkey: payer, toPubkey: a("wsolAta"), lamports: 5_000_000 }),
    new TransactionInstruction({ programId: TOKEN_PROGRAM, keys: [m(a("wsolAta"), false, true)], data: Buffer.from([17]) }),
    new TransactionInstruction({
      programId: LAUNCHLAB,
      keys: [m(payer, true, false), m(a("pool"), false, true), m(a("creatorBaseAta"), false, true), m(a("wsolAta"), false, true), m(a("baseVault"), false, true), m(a("quoteVault"), false, true)],
      data: Buffer.from([250, 234, 13, 123, 213, 156, 19, 236, 64, 75, 76, 0, 0, 0, 0, 0]),
    }),
  ];
}

const lighthouseIx = (payer: PublicKey, i: number) =>
  new TransactionInstruction({ programId: LIGHTHOUSE, keys: [m(payer, false, false)], data: Buffer.from(i % 2 ? "0605030077421702" : "06050300963cf80000000000", "hex") });

/** What the wallet signed, derived from what PLINTH handed it. */
function walletEdit(wallet: Wallet, kind: Kind, ours: TransactionInstruction[], payer: PublicKey, lighthouse: number): TransactionInstruction[] {
  if (wallet === "Phantom") {
    const cb = kind === "claim"
      ? [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 375_000 })]
      : [ComputeBudgetProgram.setComputeUnitLimit({ units: 260_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 150_000 })];
    return [...cb, ...ours];
  }
  const lh = Array.from({ length: lighthouse }, (_, i) => lighthouseIx(payer, i));
  return [...ours, ...lh, ...apiComputeBudget(kind).reverse()];
}

const PLAN: [string, Wallet, Kind, number][] = [
  ["PH-reg-1", "Phantom", "register", 0],
  ["PH-lch-1", "Phantom", "launch", 0],
  ["SF-reg-1", "Solflare", "register", 1],
  ["SF-lch-1", "Solflare", "launch", 0],
  ["SF-clm-1", "Solflare", "claim", 2],
  ["PH-clm-1", "Phantom", "claim", 0],
  ["PH-clm-2", "Phantom", "claim", 0],
  ["PH-clm-3", "Phantom", "claim", 0],
  ["PH-clm-4", "Phantom", "claim", 0],
];

function build(): Record<string, SyntheticCase> {
  const out: Record<string, SyntheticCase> = {};
  PLAN.forEach(([id, wallet, kind, lighthouse], n) => {
    const payerKp = seedKeypair(`payer-${wallet}`);
    const mintKp = kind === "launch" ? seedKeypair(`mint-${id}`) : undefined;
    const ours = core(kind, n, payerKp.publicKey, mintKp?.publicKey);
    const blockhash = pk(`blockhash-${id}`).toBase58();
    const msg = new TransactionMessage({ payerKey: payerKp.publicKey, recentBlockhash: blockhash, instructions: walletEdit(wallet, kind, ours, payerKp.publicKey, lighthouse) }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign(mintKp ? [payerKp, mintKp] : [payerKp]);
    out[id] = { wallet, kind, lighthouse, tx: Buffer.from(tx.serialize()).toString("base64"), slot: 1_000 + n };
  });
  return out;
}

/** Same shape as the internal fixture: { txs: { [id]: { tx: base64, slot } } } plus wallet/kind/lighthouse. */
export const SYNTHETIC = { source: "synthetic (fixed test seeds, not on any network)", txs: build() };
