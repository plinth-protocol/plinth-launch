// v1.0.2: facts shown in the "Verify it yourself" block on the first screen. All public, all
// checkable on any explorer. Program ID and treasury come from @plinth-protocol/launch (single source).
import { PLINTH_SPLIT_PROGRAM_ID, PLINTH_TREASURY } from "@plinth-protocol/launch";

export const TRUST = {
  programId: PLINTH_SPLIT_PROGRAM_ID,
  treasury: PLINTH_TREASURY,
  /** setAuthority -> none, slot 482177723 (2026-12-16) */
  burnTx: "3KCR7kLyfLPcXCBnTV66aickEsWXFMah6mXBLBCSgREsXVsocPUxxChFgtsp7p526iQRcUnRgVaYpbDzH6ANUZcx",
  /** sha256 of plinth_split v1.0 .so (43,944 B) = first 43,944 B of the on-chain program dump */
  soSha256: "28c07a5b271a660c4e1c5e4c44078ab2bd4cf6baa22c148ca78ddf4eafef7b17",
  soBytes: 43944,
  upgradeAuthority: "none",
} as const;

export const explorerAddress = (a: string) => `https://explorer.solana.com/address/${a}`;
export const explorerTx = (s: string) => `https://explorer.solana.com/tx/${s}`;
