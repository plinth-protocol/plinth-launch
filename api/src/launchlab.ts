// LaunchLab and Lock instruction encoding and account decoding. No Raydium SDK dependency; encoded directly from the sources (IDL, SDK source, observed txs).
import { PublicKey, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { W, u64At, pkAt, cstr } from "./borsh.ts";
import {
  LAUNCHLAB, LOCK_PROGRAM, LOCK_AUTHORITY, CPMM_PROGRAM, CPMM_AUTHORITY, METADATA_PROGRAM, TOKEN_PROGRAM,
  TOKEN_2022_PROGRAM, ATA_PROGRAM, MEMO_PROGRAM, SYSTEM_PROGRAM, RENT_SYSVAR, DISC, ACCOUNT_DISC,
} from "./consts.ts";

const enc = (s: string) => Buffer.from(s, "utf8");
const pda = (seeds: (Buffer | Uint8Array)[], prog: PublicKey) => PublicKey.findProgramAddressSync(seeds, prog)[0];

// ---------- PDA ----------
export const ll = {
  authority: () => pda([enc("vault_auth_seed")], LAUNCHLAB),
  eventAuthority: () => pda([enc("__event_authority")], LAUNCHLAB),
  platformConfig: (admin: PublicKey) => pda([enc("platform_config"), admin.toBuffer()], LAUNCHLAB),
  pool: (base: PublicKey, quote: PublicKey) => pda([enc("pool"), base.toBuffer(), quote.toBuffer()], LAUNCHLAB),
  poolVault: (pool: PublicKey, mint: PublicKey) => pda([enc("pool_vault"), pool.toBuffer(), mint.toBuffer()], LAUNCHLAB),
  platformFeeVault: (cfg: PublicKey, quote: PublicKey) =>
    pda([enc("platform_fee_vault_seed"), cfg.toBuffer(), quote.toBuffer()], LAUNCHLAB),
  platformFeeVaultAuth: () => pda([enc("platform_fee_vault_auth_seed")], LAUNCHLAB),
  creatorFeeVault: (creator: PublicKey, quote: PublicKey) =>
    pda([enc("creator_fee_vault_seed"), creator.toBuffer(), quote.toBuffer()], LAUNCHLAB),
  globalConfig: (quote: PublicKey, curveType: number, index: number) => {
    const i = Buffer.alloc(2); i.writeUInt16BE(index);
    return pda([enc("global_config"), quote.toBuffer(), Buffer.from([curveType]), i], LAUNCHLAB);
  },
  metadata: (mint: PublicKey) => pda([enc("metadata"), METADATA_PROGRAM.toBuffer(), mint.toBuffer()], METADATA_PROGRAM),
  lockedLiquidity: (nftMint: PublicKey) => pda([enc("locked_liquidity"), nftMint.toBuffer()], LOCK_PROGRAM),
};
export const ata = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey = TOKEN_PROGRAM) =>
  pda([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM);

const m = (pubkey: PublicKey, isSigner = false, isWritable = false): AccountMeta => ({ pubkey, isSigner, isWritable });

// ---------- initialize_v2 ----------
export type CurveArgs = {
  kind: "constant" | "fixed" | "linear";
  supply: bigint; totalSellA: bigint; totalFundRaisingB: bigint; migrateType: "amm" | "cpmm";
};
export type InitV2Args = {
  decimals: number; name: string; symbol: string; uri: string;
  curve: CurveArgs;
  vesting: { totalLockedAmount: bigint; cliffPeriod: bigint; unlockPeriod: bigint };
  ammFeeOn: "quote" | "both";
};

/** initialize_v2 instruction data (with discriminator). Same layout as SDK initializeV2: MintParams | CurveParams | VestingParams | AmmCreatorFeeOn */
export function encodeInitializeV2Data(a: InitV2Args, disc: Buffer = DISC.initialize_v2): Buffer {
  const w = new W().raw(disc).u8(a.decimals).str(a.name).str(a.symbol).str(a.uri);
  const mt = a.curve.migrateType === "amm" ? 0 : 1;
  if (a.curve.kind === "constant") w.u8(0).u64(a.curve.supply).u64(a.curve.totalSellA).u64(a.curve.totalFundRaisingB).u8(mt);
  else w.u8(a.curve.kind === "fixed" ? 1 : 2).u64(a.curve.supply).u64(a.curve.totalFundRaisingB).u8(mt);
  w.u64(a.vesting.totalLockedAmount).u64(a.vesting.cliffPeriod).u64(a.vesting.unlockPeriod);
  w.u8(a.ammFeeOn === "both" ? 1 : 0);
  return w.done();
}

export function initializeV2Ix(p: {
  payer: PublicKey; creator: PublicKey; globalConfig: PublicKey; platformConfig: PublicKey;
  baseMint: PublicKey; quoteMint: PublicKey; quoteTokenProgram: PublicKey; args: InitV2Args;
  platformAllowConfig?: PublicKey; platformCurveRule?: PublicKey;
}): TransactionInstruction {
  const pool = ll.pool(p.baseMint, p.quoteMint);
  const keys = [
    m(p.payer, true, true), m(p.creator), m(p.globalConfig), m(p.platformConfig), m(ll.authority()),
    m(pool, false, true), m(p.baseMint, true, true), m(p.quoteMint),
    m(ll.poolVault(pool, p.baseMint), false, true), m(ll.poolVault(pool, p.quoteMint), false, true),
    m(ll.metadata(p.baseMint), false, true),
    m(TOKEN_PROGRAM), m(p.quoteTokenProgram), m(METADATA_PROGRAM), m(SYSTEM_PROGRAM), m(RENT_SYSVAR),
    m(ll.eventAuthority()), m(LAUNCHLAB),
  ];
  if (p.platformAllowConfig) keys.push(m(p.platformAllowConfig));
  if (p.platformCurveRule) keys.push(m(p.platformCurveRule));
  return new TransactionInstruction({ programId: LAUNCHLAB, keys, data: encodeInitializeV2Data(p.args) });
}

// ---------- create_platform_config (local tests and byte comparison only; in production plinth_split calls it via CPI) ----------
export type PlatformParams = {
  platformScale: bigint; creatorScale: bigint; burnScale: bigint; feeRate: bigint;
  name: string; web: string; img: string; creatorFeeRate?: bigint; platformVestingScale?: bigint;
};
export function encodeCreatePlatformConfigData(p: PlatformParams, opts: { legacyNoVesting?: boolean } = {}): Buffer {
  const w = new W().raw(DISC.create_platform_config)
    .u64(p.platformScale).u64(p.creatorScale).u64(p.burnScale).u64(p.feeRate)
    .str(p.name).str(p.web).str(p.img).u64(p.creatorFeeRate ?? 0n);
  if (!opts.legacyNoVesting) w.u64(p.platformVestingScale ?? 0n);
  return w.done();
}
export function createPlatformConfigIx(p: {
  admin: PublicKey; feeWallet: PublicKey; nftWallet: PublicKey; cpswapConfig: PublicKey;
  transferFeeExtAuth: PublicKey; vestingWallet: PublicKey; params: PlatformParams;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: LAUNCHLAB,
    keys: [m(p.admin, true, true), m(p.feeWallet), m(p.nftWallet), m(ll.platformConfig(p.admin), false, true),
      m(p.cpswapConfig), m(SYSTEM_PROGRAM), m(p.transferFeeExtAuth), m(p.vestingWallet)],
    data: encodeCreatePlatformConfigData(p.params),
  });
}

// ---------- claim_platform_fee_from_vault (direct receipt by an EOA fee_wallet: local tests and byte comparison only) ----------
export function claimPlatformFeeFromVaultIx(p: {
  feeWallet: PublicKey; platformConfig: PublicKey; quoteMint: PublicKey; quoteTokenProgram: PublicKey;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: LAUNCHLAB,
    keys: [m(p.feeWallet, true, true), m(ll.platformFeeVaultAuth()), m(p.platformConfig),
      m(ll.platformFeeVault(p.platformConfig, p.quoteMint), false, true),
      m(ata(p.feeWallet, p.quoteMint, p.quoteTokenProgram), false, true), m(p.quoteMint),
      m(p.quoteTokenProgram), m(SYSTEM_PROGRAM), m(ATA_PROGRAM)],
    data: Buffer.from(DISC.claim_platform_fee_from_vault),
  });
}

// ---------- buy_exact_in ----------
export function encodeBuyExactInData(amountIn: bigint, minOut: bigint, shareFeeRate = 0n): Buffer {
  return new W().raw(DISC.buy_exact_in).u64(amountIn).u64(minOut).u64(shareFeeRate).done();
}
export function buyExactInIx(p: {
  payer: PublicKey; globalConfig: PublicKey; platformConfig: PublicKey; baseMint: PublicKey; quoteMint: PublicKey;
  quoteTokenProgram: PublicKey; userBase: PublicKey; userQuote: PublicKey; creator: PublicKey;
  amountIn: bigint; minOut: bigint; baseTokenProgram?: PublicKey;
}): TransactionInstruction {
  const pool = ll.pool(p.baseMint, p.quoteMint);
  return new TransactionInstruction({
    programId: LAUNCHLAB,
    keys: [m(p.payer, true, true), m(ll.authority()), m(p.globalConfig), m(p.platformConfig), m(pool, false, true),
      m(p.userBase, false, true), m(p.userQuote, false, true), m(ll.poolVault(pool, p.baseMint), false, true),
      m(ll.poolVault(pool, p.quoteMint), false, true), m(p.baseMint), m(p.quoteMint),
      m(p.baseTokenProgram ?? TOKEN_PROGRAM), m(p.quoteTokenProgram), m(ll.eventAuthority()), m(LAUNCHLAB),
      // remaining [SDK source, measured 2BhZ71]: system, platform_fee_vault, creator_fee_vault
      m(SYSTEM_PROGRAM), m(ll.platformFeeVault(p.platformConfig, p.quoteMint), false, true),
      m(ll.creatorFeeVault(p.creator, p.quoteMint), false, true)],
    data: encodeBuyExactInData(p.amountIn, p.minOut),
  });
}

// ---------- Lock collect_cp_fee (byte comparison only) ----------
export function encodeCollectCpFeeData(lpFeeAmount: bigint = 0xffffffffffffffffn): Buffer {
  return new W().raw(DISC.collect_cp_fee).u64(lpFeeAmount).done();
}

// ---------- account decoding ----------
export type GlobalConfig = {
  address: string; epoch: bigint; curveType: number; index: number; migrateFee: bigint; tradeFeeRate: bigint;
  maxShareFeeRate: bigint; minSupplyA: bigint; maxLockRate: bigint; minSellRateA: bigint; minMigrateRateA: bigint;
  minFundRaisingB: bigint; quoteMint: PublicKey; migrateToCpswapWallet: PublicKey; requiresPlatformAuth: number;
};
export function decodeGlobalConfig(address: string, b: Buffer): GlobalConfig {
  if (!b.subarray(0, 8).equals(ACCOUNT_DISC.GlobalConfig)) throw new Error("GlobalConfig discriminator mismatch");
  return {
    address, epoch: u64At(b, 8), curveType: b[16], index: b.readUInt16LE(17), migrateFee: u64At(b, 19),
    tradeFeeRate: u64At(b, 27), maxShareFeeRate: u64At(b, 35), minSupplyA: u64At(b, 43), maxLockRate: u64At(b, 51),
    minSellRateA: u64At(b, 59), minMigrateRateA: u64At(b, 67), minFundRaisingB: u64At(b, 75), quoteMint: pkAt(b, 83),
    migrateToCpswapWallet: pkAt(b, 211), requiresPlatformAuth: b[243],
  };
}
export type PlatformConfigData = {
  feeWallet: PublicKey; nftWallet: PublicKey; platformScale: bigint; creatorScale: bigint; burnScale: bigint;
  feeRate: bigint; name: string; web: string; img: string; restrictGlobalConfig: number; restrictCurveParam: number;
};
export function decodePlatformConfig(b: Buffer): PlatformConfigData {
  if (!b.subarray(0, 8).equals(ACCOUNT_DISC.PlatformConfig)) throw new Error("PlatformConfig discriminator mismatch");
  return {
    feeWallet: pkAt(b, 16), nftWallet: pkAt(b, 48), platformScale: u64At(b, 80), creatorScale: u64At(b, 88),
    burnScale: u64At(b, 96), feeRate: u64At(b, 104), name: cstr(b.subarray(112, 176)), web: cstr(b.subarray(176, 432)),
    img: cstr(b.subarray(432, 688)), restrictGlobalConfig: b[832], restrictCurveParam: b[833],
  };
}
export type PoolStateData = {
  status: number; supply: bigint; totalSellA: bigint; virtualA: bigint; virtualB: bigint; realA: bigint; realB: bigint;
  totalFundRaisingB: bigint; platformFee: bigint; configId: PublicKey; platformId: PublicKey; mintA: PublicKey;
  mintB: PublicKey; creator: PublicKey;
};
export function decodePoolState(b: Buffer): PoolStateData {
  if (!b.subarray(0, 8).equals(ACCOUNT_DISC.PoolState)) throw new Error("PoolState discriminator mismatch");
  return {
    status: b[17], supply: u64At(b, 21), totalSellA: u64At(b, 29), virtualA: u64At(b, 37), virtualB: u64At(b, 45),
    realA: u64At(b, 53), realB: u64At(b, 61), totalFundRaisingB: u64At(b, 69), platformFee: u64At(b, 85),
    configId: pkAt(b, 141), platformId: pkAt(b, 173), mintA: pkAt(b, 205), mintB: pkAt(b, 237), creator: pkAt(b, 333),
  };
}

// ---------- constant-product curve [SDK source constantProductCurve.ts, curve.ts] ----------
export function constantInitParam(supply: bigint, totalSell: bigint, totalLocked: bigint, totalFundRaising: bigint, migrateFee: bigint) {
  if (supply <= totalSell) throw new Error("supply need gt total sell");
  const sMinus = supply - totalSell - totalLocked;
  if (sMinus <= 0n) throw new Error("supplyMinusSellLocked <= 0");
  const tf = totalFundRaising - migrateFee;
  if (tf <= 0n) throw new Error("tfMinusMf <= 0");
  const numerator = (tf * totalSell * totalSell) / sMinus;
  const denominator = (tf * totalSell) / sMinus - totalFundRaising;
  if (denominator <= 0n) throw new Error("invalid input 0");
  return { a: numerator / denominator, b: (totalFundRaising * totalFundRaising) / denominator, c: totalSell };
}
const FEE_DEN = 1_000_000n;
/** First buy on a new pool: constant product after fees (protocol trade_fee + platform fee_rate). Same rounding as SDK Curve.buyExactIn (fees rounded up). */
export function quoteFirstBuy(p: { virtualA: bigint; virtualB: bigint; totalSellA: bigint; amountIn: bigint; tradeFeeRate: bigint; platformFeeRate: bigint }) {
  const rate = p.tradeFeeRate + p.platformFeeRate;
  const fee = (p.amountIn * rate + FEE_DEN - 1n) / FEE_DEN; // ceil
  const net = p.amountIn - fee;
  let out = (net * p.virtualA) / (p.virtualB + net);
  if (out > p.totalSellA) out = p.totalSellA;
  return { out, fee };
}

export { LOCK_AUTHORITY, CPMM_PROGRAM, CPMM_AUTHORITY, MEMO_PROGRAM, TOKEN_2022_PROGRAM, LOCK_PROGRAM };
