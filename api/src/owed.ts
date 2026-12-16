// plinth_split v0.2 owed accounts, recipient account status and Token-2022 transfer-fee reads.
// Basis: IDL pdas.owed_authority and settlement_rules_v02; processor.rs usable(), pay(), withdraw_owed().
import { PublicKey, type AccountMeta } from "@solana/web3.js";
import type { AccountInfo } from "./rpc.ts";
import { splitProgramId, TOKEN_2022_PROGRAM } from "./consts.ts";
import { ata } from "./launchlab.ts";

const enc = (s: string) => Buffer.from(s, "utf8");

/** ["owed", recipient, mint] @plinth_split - owed holder (no data). */
export function owedAuthority(recipient: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([enc("owed"), recipient.toBuffer(), mint.toBuffer()], splitProgramId())[0];
}
/** Owed account = ATA(owed_authority, token_program, mint). */
export function owedAta(recipient: PublicKey, mint: PublicKey, tokenProgram: PublicKey): PublicKey {
  return ata(owedAuthority(recipient, mint), mint, tokenProgram);
}

export type Recipient = { role: "creator" | "integrator" | "plinth"; wallet: PublicKey; mint: PublicKey; prog: PublicKey };

/** Tail owed pairs (holder read-only, owed account writable). Each (recipient, mint) appears once. Order = input order. */
export function owedMetas(list: Recipient[]): { metas: AccountMeta[]; pairs: { wallet: PublicKey; mint: PublicKey; authority: PublicKey; ata: PublicKey }[] } {
  const seen = new Set<string>();
  const metas: AccountMeta[] = [];
  const pairs: { wallet: PublicKey; mint: PublicKey; authority: PublicKey; ata: PublicKey }[] = [];
  for (const r of list) {
    const k = r.wallet.toBase58() + ":" + r.mint.toBase58();
    if (seen.has(k)) continue;
    seen.add(k);
    const a = owedAuthority(r.wallet, r.mint);
    const t = ata(a, r.mint, r.prog);
    metas.push({ pubkey: a, isSigner: false, isWritable: false }, { pubkey: t, isSigner: false, isWritable: true });
    pairs.push({ wallet: r.wallet, mint: r.mint, authority: a, ata: t });
  }
  return { metas, pairs };
}

const EXT_TRANSFER_FEE_CONFIG = 1;
const EXT_TRANSFER_FEE_AMOUNT = 2;
const EXT_MEMO_TRANSFER = 8;

/** Token-2022 TLV (shared by accounts and mints, from offset 166). */
export function findExt(data: Buffer, type: number): Buffer | null {
  if (data.length <= 166) return null;
  let o = 166;
  while (o + 4 <= data.length) {
    const t = data.readUInt16LE(o), len = data.readUInt16LE(o + 2);
    if (t === 0) return null;
    if (t === type) return data.subarray(o + 4, o + 4 + len);
    o += 4 + len;
  }
  return null;
}

/** Token account balance (0 if missing). */
export const tokenAmount = (a: AccountInfo): bigint => (a && a.data.length >= 72 ? a.data.readBigUInt64LE(64) : 0n);
/** TransferFeeAmount.withheld_amount of a Token-2022 token account (0 if missing). */
export function accountWithheld(a: AccountInfo): bigint {
  if (!a || a.owner !== TOKEN_2022_PROGRAM.toBase58()) return 0n;
  const e = findExt(a.data, EXT_TRANSFER_FEE_AMOUNT);
  return e && e.length >= 8 ? e.readBigUInt64LE(0) : 0n;
}
/** TransferFeeConfig of a Token-2022 mint. */
export function mintFeeConfig(a: AccountInfo): { withdrawWithheldAuthority: string | null; withheldAmount: bigint; newerBps: number } | null {
  if (!a || a.owner !== TOKEN_2022_PROGRAM.toBase58()) return null;
  const e = findExt(a.data, EXT_TRANSFER_FEE_CONFIG);
  if (!e || e.length < 108) return null;
  const w = e.subarray(32, 64);
  return {
    withdrawWithheldAuthority: w.every((x) => x === 0) ? null : new PublicKey(w).toBase58(),
    withheldAmount: e.readBigUInt64LE(64),
    newerBps: e.readUInt16LE(90 + 16),
  };
}

/**
 * Recipient account status (same rule as processor.rs usable()).
 * ok = paid directly, missing = does not exist (the program creates it and pays), memo = memo required (paid after a Memo CPI), owed = cannot receive -> kept in the owed account.
 */
export function recipientStatus(a: AccountInfo, wallet: PublicKey, mint: PublicKey, prog: PublicKey): { status: "ok" | "missing" | "memo" | "owed"; reason?: string } {
  if (!a) return { status: "missing" };
  if (a.owner !== prog.toBase58()) return { status: "owed", reason: "OWNER_PROGRAM" };
  const d = a.data;
  if (d.length < 165) return { status: "owed", reason: "NOT_ATA_LAYOUT" };
  if (!d.subarray(0, 32).equals(mint.toBuffer())) return { status: "owed", reason: "MINT_MISMATCH" };
  if (!d.subarray(32, 64).equals(wallet.toBuffer())) return { status: "owed", reason: "OWNER_CHANGED" };
  if (d[108] === 2) return { status: "owed", reason: "FROZEN" };
  if (d[108] !== 1) return { status: "owed", reason: "NOT_INITIALIZED" };
  if (prog.equals(TOKEN_2022_PROGRAM)) {
    const m = findExt(d, EXT_MEMO_TRANSFER);
    if (m && m[0] === 1) return { status: "memo" };
  }
  return { status: "ok" };
}
