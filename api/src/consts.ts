// Constants: program IDs, seeds, discriminators. plinth_split values are read from the program IDL file (fallback values below if it is missing).
import { readFileSync, existsSync, statSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";

export const IDL_PATH =
  process.env.PLINTH_SPLIT_IDL ?? decodeURIComponent(new URL("../../program/IDL_PLINTH_SPLIT.json", import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");

export const LAUNCHLAB = new PublicKey("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
export const LOCK_PROGRAM = new PublicKey("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE");
export const LOCK_AUTHORITY = new PublicKey("3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH");
export const CPMM_PROGRAM = new PublicKey("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
export const CPMM_AUTHORITY = new PublicKey("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL");
export const METADATA_PROGRAM = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const SYSTEM_PROGRAM = new PublicKey("11111111111111111111111111111111");
export const RENT_SYSVAR = new PublicKey("SysvarRent111111111111111111111111111111111");
export const COMPUTE_BUDGET = new PublicKey("ComputeBudget111111111111111111111111111111");
export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const SOL_GLOBAL_CONFIG = new PublicKey("6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX");

// LaunchLab Anchor discriminators [source: LaunchLab IDL and SDK]
export const DISC = {
  initialize_v2: Buffer.from("4399af27da102620", "hex"),
  initialize_with_token_2022: Buffer.from("25be7ede2c9aab11", "hex"),
  create_platform_config: Buffer.from("b05ac4affd71dc14", "hex"),
  claim_platform_fee_from_vault: Buffer.from("75f1c6a8f8da501d", "hex"),
  buy_exact_in: Buffer.from("faea0d7bd59c13ec", "hex"),
  collect_cp_fee: Buffer.from("081e33c7d1b8f785", "hex"),
};
// account discriminators: sha256("account:<Name>")[0..8]
export const ACCOUNT_DISC = {
  GlobalConfig: Buffer.from([149, 8, 156, 202, 160, 252, 176, 217]),
  PlatformConfig: Buffer.from([160, 78, 128, 0, 248, 83, 230, 160]),
  PoolState: Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]),
};

export const PLATFORM_CONFIG_SIZE = 944;
export const GLOBAL_CONFIG_SIZE = 371;

// ---- plinth_split (program IDL) ----
export type SplitIdl = {
  program_id: string;
  version?: string;
  constants: Record<string, unknown>;
  instructions: { name: string; discriminator: number; accounts: { i: number; name: string; optional?: boolean }[] }[];
  state_layout?: { size: number };
};

const PROVISIONAL: SplitIdl = {
  // fallback when the IDL file is missing (v1.0 mainnet address). The IDL file takes precedence when present.
  program_id: "EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ",
  constants: {
    PLINTH_TREASURY: "3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA",
    CPSWAP_CONFIG: "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2",
    INTEGRATOR_BPS: 7500,
    BPS_DENOM: 10000,
  },
  instructions: [],
  state_layout: { size: 44 },
};

let cached: { idl: SplitIdl; source: string; mtimeMs: number } | null = null;

export function splitIdl(): { idl: SplitIdl; source: string } {
  if (existsSync(IDL_PATH)) {
    const m = statSync(IDL_PATH).mtimeMs;
    if (!cached || cached.mtimeMs !== m || cached.source !== "file") {
      const idl = JSON.parse(readFileSync(IDL_PATH, "utf8")) as SplitIdl;
      cached = { idl, source: "file", mtimeMs: m };
    }
    return { idl: cached.idl, source: cached.source };
  }
  return { idl: PROVISIONAL, source: "addendum_d3_provisional" };
}

export function splitProgramId(): PublicKey {
  return new PublicKey(process.env.PLINTH_SPLIT_PROGRAM_ID ?? splitIdl().idl.program_id);
}
export function plinthTreasury(): PublicKey {
  return new PublicKey(process.env.PLINTH_TREASURY ?? String(splitIdl().idl.constants.PLINTH_TREASURY));
}
export function cpswapConfig(): PublicKey {
  return new PublicKey(String(splitIdl().idl.constants.CPSWAP_CONFIG ?? PROVISIONAL.constants.CPSWAP_CONFIG));
}
export function stateSize(): number {
  return splitIdl().idl.state_layout?.size ?? 44;
}
export function splitDisc(name: "register" | "claim_curve" | "claim_lp" | "claim_withheld" | "withdraw_owed"): number {
  const ix = splitIdl().idl.instructions.find((x) => x.name === name);
  if (ix) return ix.discriminator;
  return { register: 0, claim_curve: 1, claim_lp: 2, claim_withheld: 3, withdraw_owed: 4 }[name];
}
/** IDL account name lists (for order checks). null if missing. */
export function splitAccountNames(name: string): string[] | null {
  const ix = splitIdl().idl.instructions.find((x) => x.name === name);
  return ix ? ix.accounts.sort((a, b) => a.i - b.i).map((a) => a.name) : null;
}

// fixed LaunchLab platform config values (IDL launchlab_platform_params_fixed)
export const OUR_PLATFORM = {
  fee_rate: 10000n,
  platform_scale: 1_000_000n,
  creator_scale: 0n,
  burn_scale: 0n,
};
