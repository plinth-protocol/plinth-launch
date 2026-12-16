import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  CPMM_PROGRAM_ID,
  LAUNCHLAB_PROGRAM_ID,
  LOCK_CPMM_PROGRAM_ID,
  METADATA_PROGRAM_ID,
  MEMO_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "./constants.js";
import { deriveIntegratorPdas } from "./pda.js";

export const BASE_PROGRAM_ALLOWLIST: readonly string[] = [
  SYSTEM_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  ATA_PROGRAM_ID,
  LAUNCHLAB_PROGRAM_ID,
  LOCK_CPMM_PROGRAM_ID,
  CPMM_PROGRAM_ID,
  METADATA_PROGRAM_ID,
  MEMO_PROGRAM_ID,
  "AddressLookupTab1e1111111111111111111111111", // claim_lp ALT path (create + extend by the caller); exact template in policy.ts
];

export interface VerifyExpect {
  /** Wallet that must be the fee payer (first static account key). */
  feePayer: string;
  /** Integrator whose LaunchLab platform config must be referenced (launch/register/claim). */
  integrator?: string;
  /** plinth_split program ID. If absent, PDA checks are skipped and pdaChecked=false. */
  programId?: string | null;
  /** Signers that may be required besides the fee payer (e.g. the new mint). */
  allowedExtraSigners?: string[];
  /** Which derived accounts must appear in the tx (default: platformConfig). */
  mustReference?: Array<"platformConfig" | "vault" | "state">;
}

export interface VerifyReport {
  ok: true;
  feePayer: string;
  requiredSigners: string[];
  programs: string[];
  pdaChecked: boolean;
  platformConfig?: string;
  vault?: string;
  /** Lamports leaving the fee payer through top-level System transfer/createAccount (CPI spend not included). */
  topLevelLamportsFromPayer: bigint;
  usesLookupTables: boolean;
  recentBlockhash: string;
}

export class TxVerificationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "TxVerificationError";
  }
}

export function decodeTx(txBase64: string): VersionedTransaction {
  const bytes = Buffer.from(txBase64, "base64");
  if (bytes.length === 0 || bytes.length > 1232) {
    throw new TxVerificationError(`transaction size out of range: ${bytes.length}`);
  }
  return VersionedTransaction.deserialize(bytes);
}

function readU64LE(data: Uint8Array, off: number): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(data[off + i]);
  return v;
}

/**
 * Local check of an API-built transaction before the caller signs it.
 * Defends against a wrong or compromised API: fee payer must be the caller,
 * every invoked program must be on the allowlist, extra required signers must
 * be expected, and (when programId is known) the integrator's deterministic
 * LaunchLab platform config must be referenced, so fees cannot be redirected
 * to a look-alike vault.
 */
export function verifyTx(tx: VersionedTransaction, expect: VerifyExpect): VerifyReport {
  const msg = tx.message;
  const keys = msg.staticAccountKeys.map((k) => k.toBase58());
  const nSig = msg.header.numRequiredSignatures;
  if (keys.length === 0) throw new TxVerificationError("no account keys");
  if (keys[0] !== expect.feePayer) {
    throw new TxVerificationError(`fee payer ${keys[0]} is not the caller wallet ${expect.feePayer}`);
  }
  const requiredSigners = keys.slice(0, nSig);
  const extra = new Set(expect.allowedExtraSigners ?? []);
  for (const s of requiredSigners.slice(1)) {
    if (!extra.has(s)) throw new TxVerificationError(`unexpected required signer ${s}`);
  }

  const allow = new Set<string>(BASE_PROGRAM_ALLOWLIST);
  if (expect.programId) allow.add(expect.programId);
  const programs = new Set<string>();
  let lamports = 0n;
  for (const ix of msg.compiledInstructions) {
    if (ix.programIdIndex >= keys.length) {
      throw new TxVerificationError("program id resolved through a lookup table; refused");
    }
    const pid = keys[ix.programIdIndex];
    if (!allow.has(pid)) throw new TxVerificationError(`program not on allowlist: ${pid}`);
    programs.add(pid);
    if (pid === SYSTEM_PROGRAM_ID && ix.data.length >= 12) {
      const kind = ix.data[0] | (ix.data[1] << 8) | (ix.data[2] << 16) | (ix.data[3] << 24);
      const from = ix.accountKeyIndexes[0];
      if ((kind === 0 || kind === 2) && from === 0) lamports += readU64LE(ix.data, 4);
    }
  }

  const report: VerifyReport = {
    ok: true,
    feePayer: keys[0],
    requiredSigners,
    programs: [...programs],
    pdaChecked: false,
    topLevelLamportsFromPayer: lamports,
    usesLookupTables: msg.addressTableLookups.length > 0,
    recentBlockhash: msg.recentBlockhash,
  };

  if (expect.integrator && expect.programId) {
    const pdas = deriveIntegratorPdas(expect.programId, expect.integrator);
    for (const field of expect.mustReference ?? ["platformConfig"]) {
      const want = pdas[field];
      if (!keys.includes(want)) {
        throw new TxVerificationError(`transaction does not reference the integrator's ${field} ${want}`);
      }
    }
    report.pdaChecked = true;
    report.platformConfig = pdas.platformConfig;
    report.vault = pdas.vault;
  }
  return report;
}

export function toPublicKey(a: string): PublicKey {
  return new PublicKey(a);
}
