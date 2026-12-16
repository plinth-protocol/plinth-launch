// Deterministic addresses and exact instruction-data encoders used to rebuild the
// expected instruction list locally. Sources: build/api/src/{launchlab,split}.ts,
// program/IDL_PLINTH_SPLIT.json, Raydium SDK V2 (build/d13/src), SPL docs.
import { PublicKey } from "@solana/web3.js";
import {
  ATA_PROGRAM_ID,
  LAUNCHLAB_PROGRAM_ID,
  LOCK_CPMM_PROGRAM_ID,
  METADATA_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "./constants.js";

const enc = (s: string) => Buffer.from(s, "utf8");
const pk = (s: string) => new PublicKey(s);
const pda = (seeds: Buffer[], prog: string) => PublicKey.findProgramAddressSync(seeds, pk(prog))[0].toBase58();

export const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111";
export const CPSWAP_CONFIG = "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2";
export const LOCK_AUTHORITY = "3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH";
export const CPMM_AUTHORITY = "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL";

export const LL_DISC = {
  initialize_v2: "4399af27da102620",
  buy_exact_in: "faea0d7bd59c13ec",
};

export const ll = {
  authority: () => pda([enc("vault_auth_seed")], LAUNCHLAB_PROGRAM_ID),
  eventAuthority: () => pda([enc("__event_authority")], LAUNCHLAB_PROGRAM_ID),
  pool: (base: string, quote: string) => pda([enc("pool"), pk(base).toBuffer(), pk(quote).toBuffer()], LAUNCHLAB_PROGRAM_ID),
  poolVault: (pool: string, mint: string) => pda([enc("pool_vault"), pk(pool).toBuffer(), pk(mint).toBuffer()], LAUNCHLAB_PROGRAM_ID),
  platformFeeVault: (cfg: string, quote: string) =>
    pda([enc("platform_fee_vault_seed"), pk(cfg).toBuffer(), pk(quote).toBuffer()], LAUNCHLAB_PROGRAM_ID),
  platformFeeVaultAuth: () => pda([enc("platform_fee_vault_auth_seed")], LAUNCHLAB_PROGRAM_ID),
  creatorFeeVault: (creator: string, quote: string) =>
    pda([enc("creator_fee_vault_seed"), pk(creator).toBuffer(), pk(quote).toBuffer()], LAUNCHLAB_PROGRAM_ID),
  globalConfig: (quote: string, curveType = 0, index = 0) => {
    const i = Buffer.alloc(2);
    i.writeUInt16BE(index);
    return pda([enc("global_config"), pk(quote).toBuffer(), Buffer.from([curveType]), i], LAUNCHLAB_PROGRAM_ID);
  },
  metadata: (mint: string) => pda([enc("metadata"), pk(METADATA_PROGRAM_ID).toBuffer(), pk(mint).toBuffer()], METADATA_PROGRAM_ID),
  lockedLiquidity: (nftMint: string) => pda([enc("locked_liquidity"), pk(nftMint).toBuffer()], LOCK_CPMM_PROGRAM_ID),
};

/** v0.2 owed-balance holder: PDA["owed", recipient, mint] of plinth_split */
export const owedAuthority = (programId: string, recipient: string, mint: string) =>
  pda([enc("owed"), pk(recipient).toBuffer(), pk(mint).toBuffer()], programId);

export const ata = (owner: string, mint: string, tokenProgram: string = TOKEN_PROGRAM_ID) =>
  pda([pk(owner).toBuffer(), pk(tokenProgram).toBuffer(), pk(mint).toBuffer()], ATA_PROGRAM_ID);

// ---- borsh-ish writers ----
export function u64le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}
export function u32le(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
}
export function bstr(s: string): Buffer {
  const b = enc(s);
  return Buffer.concat([u32le(b.length), b]);
}

/** plinth_split register data: [0] when the integrator does not sign, else [0, name, web, img]. */
export function registerData(integratorSigns: boolean, name?: string, web?: string, img?: string): Buffer {
  if (!integratorSigns) return Buffer.from([0]);
  return Buffer.concat([Buffer.from([0]), bstr(name ?? "PLINTH"), bstr(web ?? ""), bstr(img ?? "")]);
}

// ---- readers ----
export class Reader {
  o = 0;
  constructor(private b: Uint8Array) {}
  u8() {
    if (this.o + 1 > this.b.length) throw new Error("short data");
    return this.b[this.o++];
  }
  u32() {
    if (this.o + 4 > this.b.length) throw new Error("short data");
    const v = Buffer.from(this.b.subarray(this.o, this.o + 4)).readUInt32LE();
    this.o += 4;
    return v;
  }
  u64() {
    if (this.o + 8 > this.b.length) throw new Error("short data");
    const v = Buffer.from(this.b.subarray(this.o, this.o + 8)).readBigUInt64LE();
    this.o += 8;
    return v;
  }
  str() {
    const n = this.u32();
    if (n > 1024 || this.o + n > this.b.length) throw new Error("bad string");
    const s = Buffer.from(this.b.subarray(this.o, this.o + n)).toString("utf8");
    this.o += n;
    return s;
  }
  hex(n: number) {
    if (this.o + n > this.b.length) throw new Error("short data");
    const s = Buffer.from(this.b.subarray(this.o, this.o + n)).toString("hex");
    this.o += n;
    return s;
  }
  end() {
    return this.o === this.b.length;
  }
}
