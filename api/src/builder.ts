// Stateless tx builder. No keys, no signing, no sending. Every result is an unsigned VersionedTransaction (v0), base64.
import {
  PublicKey, TransactionMessage, VersionedTransaction, SystemProgram, ComputeBudgetProgram,
  AddressLookupTableAccount, AddressLookupTableProgram, TransactionInstruction,
} from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction, createCloseAccountInstruction,
} from "@solana/spl-token";
import { ReadRpc } from "./rpc.ts";
import { HttpError, req, pubkey, text, u64, oneOf, obj, URI_RE } from "./validate.ts";
import {
  LAUNCHLAB, LOCK_PROGRAM, CPMM_PROGRAM, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, WSOL_MINT, ACCOUNT_DISC, GLOBAL_CONFIG_SIZE,
  PLATFORM_CONFIG_SIZE, OUR_PLATFORM, plinthTreasury, splitProgramId, splitIdl, stateSize, SOL_GLOBAL_CONFIG,
} from "./consts.ts";
import {
  ll, ata, initializeV2Ix, buyExactInIx, decodeGlobalConfig, decodePlatformConfig, decodePoolState, constantInitParam,
  quoteFirstBuy, type GlobalConfig,
} from "./launchlab.ts";
import { splitPdas, registerIx, claimCurveIx, claimLpIx, lpStaticAddresses, claimWithheldIx, withdrawOwedIx, harvestIx, memoMeta, lpAltAddresses } from "./split.ts";
import { owedMetas, owedAuthority, recipientStatus, tokenAmount, accountWithheld, mintFeeConfig, type Recipient } from "./owed.ts";
import { classifyMint, type MintRisk } from "./quote_risk.ts";
import { MEMO_PROGRAM } from "./launchlab.ts";

export const VERSION = "1.2.0";
const SIG_FEE = 5000;
const METAPLEX_CREATE_FEE = 10_000_000; // [measured] Metaplex fee of 0.01 SOL inside the 11,892,625 metadata cost of 2BhZ71
const POOL_STATE_SIZE = 429; // [measured] 1,434,275 lamports <-> 429 B
const METADATA_SIZE_EST = 607; // [measured, approx.] 1,892,625 lamports <-> 607 B (varies with name/uri length)
const MAX_TX = 1232;
const USD_QUOTES = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB"]);

// ---------- common ----------
export async function compile(rpc: ReadRpc, payer: PublicKey, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[] = []) {
  const { blockhash, lastValidBlockHeight } = await rpc.blockhash();
  const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message(alts);
  const tx = new VersionedTransaction(msg); // signature slots are zero bytes; the server never signs.
  const bytes = tx.serialize();
  const signers = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures).map((k) => k.toBase58());
  return { tx: Buffer.from(bytes).toString("base64"), size: bytes.length, signers, feePayer: payer.toBase58(), recentBlockhash: blockhash, lastValidBlockHeight };
}
const sol = (l: number | bigint) => (Number(l) / 1e9).toFixed(9).replace(/0+$/, "").replace(/\.$/, "");

function costBlock(rent: Record<string, number>, signers: number, extra: Record<string, number> = {}) {
  const rentTotal = Object.values(rent).reduce((a, b) => a + b, 0);
  const signatureFees = signers * SIG_FEE;
  const extraTotal = Object.values(extra).reduce((a, b) => a + b, 0);
  const total = rentTotal + signatureFees + extraTotal;
  return { lamports: { rent, rentTotal, signatureFees, ...extra, total }, sol: sol(total) };
}

// ---------- quotes (all GlobalConfigs) ----------
type QuoteRow = {
  globalConfig: string; quoteMint: string; curveType: number; index: number; tokenProgram: string | null; decimals: number | null;
  tradeFeeRate: string; migrateFee: string; maxShareFeeRate: string; minSupplyA: string; minSellRateA: string;
  minMigrateRateA: string; maxLockRate: string; minFundRaisingB: string; requiresPlatformAuth: number;
  defaults: { supply: string; totalSellA: string; totalFundRaisingB: string | null; decimals: 6 };
  /** Quote mint risk class. "block" excludes the quote from the default /v1/quotes list and from /v1/launch. */
  risk: { level: MintRisk["level"]; block: string[]; warn: string[]; extensions: string[]; freezeAuthority: string | null };
  launchable: boolean;
};
/** Reasons a settlement tx certainly fails on-chain (then /v1/claim returns 409). Other risks only add warnings. */
const UNCLAIMABLE = ["NON_TRANSFERABLE", "TRANSFER_HOOK:", "PAUSED", "DEFAULT_FROZEN", "MINT_MISSING", "NOT_TOKEN_PROGRAM", "BAD_MINT"];
export function unclaimableReasons(r: MintRisk): string[] { return r.block.filter((b) => UNCLAIMABLE.some((u) => b.startsWith(u))); }
function riskOut(k: MintRisk) { return { level: k.level, block: k.block, warn: k.warn, extensions: k.extensions.map((e) => e.name), freezeAuthority: k.freezeAuthority }; }
const quoteCache = new Map<string, { at: number; rows: QuoteRow[]; cfg: Map<string, GlobalConfig> }>();
const QUOTE_TTL = 10 * 60_000;

export function defaultCurve(g: GlobalConfig) {
  const supply = 1_000_000_000_000_000n;
  const totalSellA = 793_100_000_000_000n;
  // SDK defaults: SOL 85 SOL, USD-like 12,500. Other quotes have no default because their price is unknown (the caller decides).
  let tf: bigint | null = null;
  if (g.quoteMint.equals(WSOL_MINT)) tf = 85_000_000_000n;
  else if (USD_QUOTES.has(g.quoteMint.toBase58())) tf = 12_500_000_000n;
  if (tf !== null && tf < g.minFundRaisingB) tf = g.minFundRaisingB;
  return { supply, totalSellA, totalFundRaisingB: tf };
}

export async function quotes(rpc: ReadRpc, refresh = false) {
  const hit = quoteCache.get(rpc.url);
  if (hit && !refresh && Date.now() - hit.at < QUOTE_TTL) return hit;
  const r = await rpc.call<any[]>("getProgramAccounts", [LAUNCHLAB.toBase58(), {
    encoding: "base64", commitment: "confirmed",
    filters: [{ dataSize: GLOBAL_CONFIG_SIZE }, { memcmp: { offset: 0, bytes: bs58(ACCOUNT_DISC.GlobalConfig) } }],
  }]);
  const cfgs = r.map((a) => decodeGlobalConfig(a.pubkey, Buffer.from(a.account.data[0], "base64")));
  const mints = await rpc.accounts(cfgs.map((c) => c.quoteMint));
  const cfg = new Map<string, GlobalConfig>();
  const rows: QuoteRow[] = cfgs.map((g, i) => {
    cfg.set(g.address, g);
    const mi = mints[i];
    const d = defaultCurve(g);
    const k = classifyMint(mi);
    return {
      globalConfig: g.address, quoteMint: g.quoteMint.toBase58(), curveType: g.curveType, index: g.index,
      tokenProgram: mi ? mi.owner : null, decimals: mi && mi.data.length >= 45 ? mi.data[44] : null,
      tradeFeeRate: String(g.tradeFeeRate), migrateFee: String(g.migrateFee), maxShareFeeRate: String(g.maxShareFeeRate),
      minSupplyA: String(g.minSupplyA), minSellRateA: String(g.minSellRateA), minMigrateRateA: String(g.minMigrateRateA),
      maxLockRate: String(g.maxLockRate), minFundRaisingB: String(g.minFundRaisingB), requiresPlatformAuth: g.requiresPlatformAuth,
      defaults: { supply: String(d.supply), totalSellA: String(d.totalSellA), totalFundRaisingB: d.totalFundRaisingB === null ? null : String(d.totalFundRaisingB), decimals: 6 },
      risk: riskOut(k), launchable: k.level !== "block",
    };
  });
  rows.sort((a, b) => (a.quoteMint === WSOL_MINT.toBase58() ? -1 : b.quoteMint === WSOL_MINT.toBase58() ? 1 : a.quoteMint.localeCompare(b.quoteMint)));
  const v = { at: Date.now(), rows, cfg };
  quoteCache.set(rpc.url, v);
  return v;
}
const bs58 = (b: Buffer) => encodeB58(b);
function encodeB58(b: Buffer): string {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let x = BigInt("0x" + (b.toString("hex") || "0")); let s = "";
  while (x > 0n) { s = A[Number(x % 58n)] + s; x /= 58n; }
  for (const c of b) { if (c === 0) s = "1" + s; else break; }
  return s;
}

/** Finds the GlobalConfig by quoteMint or globalConfig. Reads the account directly first so an incomplete getProgramAccounts (e.g. a local validator) still works. */
async function resolveGlobal(rpc: ReadRpc, quoteMint?: PublicKey, globalConfig?: PublicKey): Promise<GlobalConfig> {
  const addr = globalConfig ?? (quoteMint ? ll.globalConfig(quoteMint, 0, 0) : SOL_GLOBAL_CONFIG);
  const a = await rpc.account(addr);
  if (!a || a.owner !== LAUNCHLAB.toBase58()) throw new HttpError(404, "UNKNOWN_QUOTE", `GlobalConfig not found: ${addr.toBase58()}`, "quoteMint");
  const g = decodeGlobalConfig(addr.toBase58(), a.data);
  if (quoteMint && !g.quoteMint.equals(quoteMint)) throw new HttpError(400, "BAD_INPUT", "globalConfig and quoteMint do not match", "globalConfig");
  return g;
}

// ---------- fake-vault impersonation guard ----------
export async function configCheck(rpc: ReadRpc, integrator: PublicKey) {
  const d = splitPdas(integrator);
  const a = await rpc.account(d.platformConfig);
  if (!a) return { registered: false, ok: false, reasons: ["NOT_REGISTERED"], pdas: d, data: null as any };
  const reasons: string[] = [];
  if (a.owner !== LAUNCHLAB.toBase58()) reasons.push("owner != LaunchLab");
  if (a.data.length !== PLATFORM_CONFIG_SIZE) reasons.push(`size ${a.data.length} != 944`);
  let data: ReturnType<typeof decodePlatformConfig> | null = null;
  try { data = decodePlatformConfig(a.data); } catch (e) { reasons.push(String((e as Error).message)); }
  if (data) {
    if (!data.feeWallet.equals(d.vault)) reasons.push("fee_wallet != vault PDA");
    if (!data.nftWallet.equals(d.vault)) reasons.push("nft_wallet != vault PDA");
    if (data.feeRate !== OUR_PLATFORM.fee_rate) reasons.push(`fee_rate ${data.feeRate} != 10000`);
    if (data.platformScale !== OUR_PLATFORM.platform_scale) reasons.push("platform_scale != 1e6");
    if (data.creatorScale !== 0n) reasons.push("creator_scale != 0");
    if (data.burnScale !== 0n) reasons.push("burn_scale != 0");
  }
  return { registered: true, ok: reasons.length === 0, reasons, pdas: d, data };
}
function assertOurs(c: Awaited<ReturnType<typeof configCheck>>) {
  if (c.registered && !c.ok) throw new HttpError(409, "FAKE_OR_FOREIGN_CONFIG", "config check failed: " + c.reasons.join("; "));
}

// ---------- register ----------
export async function buildRegister(rpc: ReadRpc, body: any) {
  const payer = req(body.payer, "payer");
  const integrator = req(body.integrator, "integrator");
  const name = text(body.name, "name", 64, { optional: true });
  const web = text(body.web, "web", 256, { optional: true });
  const img = text(body.img, "img", 256, { optional: true });
  const c = await configCheck(rpc, integrator);
  assertOurs(c);
  const integratorSigns = body.integratorSigns === true || payer.equals(integrator);
  const r = registerIx({ payer, integrator, integratorSigns, name, web, img });
  const ixs = [r.ix];
  const t = await compile(rpc, payer, ixs);
  const rent: Record<string, number> = c.registered ? {} : { platformConfig: await rpc.rent(PLATFORM_CONFIG_SIZE), state: await rpc.rent(stateSize()) };
  return {
    ...t, txs: [{ tx: t.tx, purpose: "register", signers: t.signers, size: t.size }], alreadyRegistered: c.registered,
    accounts: pdaOut(r.pdas, integrator),
    cost: costBlock(rent, t.signers.length),
    summary: c.registered
      ? `Integrator ${short(integrator)} is already registered. This tx changes nothing and succeeds (idempotent).`
      : `Registers integrator ${short(integrator)}. Payer ${short(payer)} pays the config rent and the state rent. Name: ${integratorSigns ? `"${name ?? "PLINTH"}"` : "default (PLINTH, integrator did not sign)"}.`,
    warnings: [] as string[],
  };
}
const short = (p: PublicKey | string) => { const s = String(p); return s.slice(0, 4) + "…" + s.slice(-4); };
function pdaOut(d: ReturnType<typeof splitPdas>, integrator: PublicKey) {
  return { integrator: integrator.toBase58(), plinthSplit: d.programId.toBase58(), admin: d.admin.toBase58(), vault: d.vault.toBase58(), state: d.state.toBase58(), platformConfig: d.platformConfig.toBase58() };
}

// ---------- launch ----------
export async function buildLaunch(rpc: ReadRpc, body: any) {
  const creator = req(body.creator, "creator");
  const payer = pubkey(body.payer, "payer", { optional: true }) ?? creator;
  const baseMint = req(body.baseMint, "baseMint");
  const integrator = pubkey(body.integrator, "integrator", { optional: true }) ?? plinthTreasury();
  const name = text(body.name, "name", 32, { min: 1 })!;
  const symbol = text(body.symbol, "symbol", 10, { min: 1 })!;
  const uri = text(body.uri, "uri", 200, { min: 8, pattern: URI_RE })!;
  const quoteMint = pubkey(body.quoteMint, "quoteMint", { optional: true });
  const globalConfig = pubkey(body.globalConfig, "globalConfig", { optional: true });
  const curveIn = obj(body.curve, "curve");
  const vestIn = obj(body.vesting, "vesting");
  const buyIn = body.initialBuy === undefined ? null : obj(body.initialBuy, "initialBuy");
  const meta = obj(body.platformMeta, "platformMeta");
  const ammFeeOn = oneOf(body.creatorFeeOn, "creatorFeeOn", ["quote", "both"], "quote");
  const migrateType = oneOf(curveIn.migrateType, "curve.migrateType", ["cpmm", "amm"], "cpmm");
  const cuPrice = u64(body.computeUnitPrice, "computeUnitPrice", { optional: true });
  if (baseMint.equals(payer) || baseMint.equals(creator)) throw new HttpError(400, "BAD_INPUT", "baseMint must be a new keypair", "baseMint");

  // 1) refuse an existing mint account (initialize succeeds only with a new keypair)
  const [g, baseInfo, c] = await Promise.all([resolveGlobal(rpc, quoteMint, globalConfig), rpc.account(baseMint), configCheck(rpc, integrator)]);
  if (baseInfo) throw new HttpError(400, "BAD_INPUT", "baseMint account already exists; generate a new keypair", "baseMint");
  assertOurs(c);
  if (g.requiresPlatformAuth) throw new HttpError(409, "UNKNOWN_QUOTE", "this GlobalConfig requires platform authorization", "globalConfig");
  const quote = g.quoteMint;
  const quoteMintInfo = await rpc.account(quote);
  if (!quoteMintInfo) throw new HttpError(404, "UNKNOWN_QUOTE", "quote mint account not found", "quoteMint");
  const quoteTokenProgram = new PublicKey(quoteMintInfo.owner);
  if (!quoteTokenProgram.equals(TOKEN_PROGRAM) && !quoteTokenProgram.equals(TOKEN_2022_PROGRAM))
    throw new HttpError(400, "BAD_INPUT", "quote mint owner is not a token program", "quoteMint");
  // Token-2022 extension risk: no launch tx for mints whose settlement would fail or whose split would drift.
  const qRisk = classifyMint(quoteMintInfo);
  if (qRisk.level === "block") throw new HttpError(409, "UNSUPPORTED_QUOTE", "this quote is not compatible with PLINTH settlement: " + qRisk.block.join(" | "), "quoteMint");

  // 2) curve values and GlobalConfig constraints [source: SDK Curve.checkParam]
  const d = defaultCurve(g);
  const supply = u64(curveIn.supply, "curve.supply", { optional: true }) ?? d.supply;
  const totalSellA = u64(curveIn.totalSellA, "curve.totalSellA", { optional: true }) ?? d.totalSellA;
  const totalFundRaisingB = u64(curveIn.totalFundRaisingB, "curve.totalFundRaisingB", { optional: d.totalFundRaisingB !== null, min: 1n }) ?? d.totalFundRaisingB!;
  const totalLockedAmount = u64(vestIn.totalLockedAmount, "vesting.totalLockedAmount", { optional: true }) ?? 0n;
  const cliffPeriod = u64(vestIn.cliffPeriod, "vesting.cliffPeriod", { optional: true }) ?? 0n;
  const unlockPeriod = u64(vestIn.unlockPeriod, "vesting.unlockPeriod", { optional: true }) ?? 0n;
  checkCurve(g, { supply, totalSellA, totalFundRaisingB, totalLockedAmount, migrateType });
  let init: { a: bigint; b: bigint };
  try { init = constantInitParam(supply, totalSellA, totalLockedAmount, totalFundRaisingB, g.migrateFee); }
  catch (e) { throw new HttpError(409, "CURVE_PARAM", (e as Error).message); }
  // initial virtual reserves sanity: virtualB >= 1e3 atomic units, virtualA > totalSellA (prevents curves broken by rounding)
  if (init.b < 1000n || init.a <= totalSellA) throw new HttpError(409, "CURVE_PARAM", `abnormal initial curve values (virtualA ${init.a}, virtualB ${init.b}); increase totalFundRaisingB`);

  // 3) assemble instructions
  const ixs: TransactionInstruction[] = [];
  const warnings: string[] = qRisk.warn.map((w) => "quote risk: " + w);
  const pdas = c.pdas;
  if (cuPrice && cuPrice > 0n) { ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice })); }
  const rent: Record<string, number> = {};
  let registerIncluded = false;
  let registerIxRef: TransactionInstruction | null = null;
  if (!c.registered) {
    const r = registerIx({ payer, integrator, integratorSigns: false, name: text(meta.name, "platformMeta.name", 64, { optional: true }) });
    ixs.push(r.ix); registerIncluded = true; registerIxRef = r.ix;
    rent.platformConfig = await rpc.rent(PLATFORM_CONFIG_SIZE); rent.state = await rpc.rent(stateSize());
    if (meta.name || meta.web || meta.img) warnings.push("platformMeta is applied only by /v1/register signed by the integrator itself. The registration inside a launch tx uses the default name PLINTH.");
  } else if (c.data && (c.data.restrictGlobalConfig || c.data.restrictCurveParam)) {
    throw new HttpError(409, "FAKE_OR_FOREIGN_CONFIG", "config has restriction flags set");
  }
  const args = {
    decimals: 6, name, symbol, uri,
    curve: { kind: "constant" as const, supply, totalSellA, totalFundRaisingB, migrateType },
    vesting: { totalLockedAmount, cliffPeriod, unlockPeriod }, ammFeeOn,
  };
  if (g.curveType !== 0) throw new HttpError(409, "CURVE_PARAM", `curveType ${g.curveType} is not supported yet (all 693 current configs use 0)`);
  ixs.push(initializeV2Ix({ payer, creator, globalConfig: new PublicKey(g.address), platformConfig: pdas.platformConfig, baseMint, quoteMint: quote, quoteTokenProgram, args }));
  const pool = ll.pool(baseMint, quote);
  rent.poolState = await rpc.rent(POOL_STATE_SIZE);
  rent.baseMint = await rpc.rent(82);
  rent.baseVault = await rpc.rent(165);
  rent.quoteVault = await rpc.rent(qRisk.vaultSize);
  rent.metadata = (await rpc.rent(METADATA_SIZE_EST)) + METAPLEX_CREATE_FEE;

  // 4) initial buy (optional)
  const extra: Record<string, number> = {};
  let buyOut: { minOut: string; expectedOut: string } | null = null;
  if (buyIn) {
    const amountIn = u64(buyIn.amountIn, "initialBuy.amountIn", { min: 1n })!;
    const slip = u64(buyIn.slippageBps, "initialBuy.slippageBps", { optional: true }) ?? 100n;
    if (slip > 5000n) throw new HttpError(400, "BAD_INPUT", "slippageBps ≤ 5000", "initialBuy.slippageBps");
    const q = quoteFirstBuy({ virtualA: init.a, virtualB: init.b, totalSellA, amountIn, tradeFeeRate: g.tradeFeeRate, platformFeeRate: OUR_PLATFORM.fee_rate });
    const minOut = (q.out * (10_000n - slip)) / 10_000n;
    buyOut = { expectedOut: String(q.out), minOut: String(minOut) };
    const userBase = ata(payer, baseMint, TOKEN_PROGRAM);
    const userQuote = ata(payer, quote, quoteTokenProgram);
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, userBase, payer, baseMint, TOKEN_PROGRAM));
    rent.buyerBaseAta = await rpc.rent(165);
    const isSol = quote.equals(WSOL_MINT);
    if (isSol) {
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, userQuote, payer, WSOL_MINT, TOKEN_PROGRAM),
        SystemProgram.transfer({ fromPubkey: payer, toPubkey: userQuote, lamports: amountIn }), createSyncNativeInstruction(userQuote));
    }
    ixs.push(buyExactInIx({ payer, globalConfig: new PublicKey(g.address), platformConfig: pdas.platformConfig, baseMint, quoteMint: quote, quoteTokenProgram, userBase, userQuote, creator, amountIn, minOut }));
    if (isSol) ixs.push(createCloseAccountInstruction(userQuote, payer, payer));
    const [pfv, cfv] = await rpc.accounts([ll.platformFeeVault(pdas.platformConfig, quote), ll.creatorFeeVault(creator, quote)]);
    if (!pfv) rent.platformFeeVault = await rpc.rent(qRisk.vaultSize);
    if (!cfv) rent.creatorFeeVault = await rpc.rent(qRisk.vaultSize);
    if (isSol) extra.initialBuy = Number(amountIn); else warnings.push(`the initial buy of ${amountIn} (quote atomic units) is paid from the payer's quote ATA`);
  }

  // If one tx exceeds 1232 B, only the registration moves to a preceding tx. Launch and initial buy stay atomic in one tx (prevents front-running the creator's buy).
  let t = await compile(rpc, payer, ixs);
  let txs = [{ tx: t.tx, signers: t.signers, size: t.size, purpose: "launch" }];
  if (t.size > MAX_TX && registerIxRef) {
    const t1 = await compile(rpc, payer, ixs.filter((x) => x.programId.equals(ComputeBudgetProgram.programId) || x === registerIxRef));
    t = await compile(rpc, payer, ixs.filter((x) => x !== registerIxRef));
    txs = [{ tx: t1.tx, signers: t1.signers, size: t1.size, purpose: "register" }, { tx: t.tx, signers: t.signers, size: t.size, purpose: "launch" }];
    warnings.push("The tx exceeded 1232 B and was split in 2: txs[0] registration (idempotent), then after it confirms txs[1] launch + initial buy. Process txs in order, one at a time: right before signing each tx, re-stamp it with the latest blockhash, then sign, send and confirm it; start the next tx only after the previous tx's accounts are visible at 'confirmed'. The baseMint keypair signs txs[1] after that re-stamp. Do not sign both at once with signAllTransactions (the second tx's blockhash can expire before the first one confirms).");
  }
  if (t.size > MAX_TX) throw new HttpError(409, "CURVE_PARAM", `tx size ${t.size} > 1232; shorten name/uri or drop initialBuy`);
  const allSigners = [...new Set(txs.flatMap((x) => x.signers))];
  const direct = integrator.equals(plinthTreasury());
  return {
    ...t, txs,
    accounts: {
      ...pdaOut(pdas, integrator), mode: direct ? "direct" : "integrator", globalConfig: g.address, quoteMint: quote.toBase58(),
      quoteTokenProgram: quoteTokenProgram.toBase58(), baseMint: baseMint.toBase58(), pool: pool.toBase58(),
      baseVault: ll.poolVault(pool, baseMint).toBase58(), quoteVault: ll.poolVault(pool, quote).toBase58(),
      metadata: ll.metadata(baseMint).toBase58(), creator: creator.toBase58(), payer: payer.toBase58(),
    },
    registerIncluded,
    curve: { supply: String(supply), totalSellA: String(totalSellA), totalFundRaisingB: String(totalFundRaisingB), migrateType, virtualA: String(init.a), virtualB: String(init.b) },
    initialBuy: buyOut,
    cost: costBlock(rent, txs.reduce((a, x) => a + x.signers.length, 0), extra),
    signersAll: allSigners,
    summary: `Launches token ${symbol} on LaunchLab (quote ${short(quote)}, ${direct ? "direct launch = platform share 100 % PLINTH" : `via integrator ${short(integrator)} = platform share 75 % integrator / 25 % PLINTH`}).` +
      (registerIncluded ? " The integrator has no config yet; it is registered first (paid by the payer)." : "") +
      (buyOut ? ` Initial buy ${buyIn!.amountIn} -> at least ${buyOut.minOut} tokens.` : "") + ` Signers: payer and the baseMint keypair.`,
    warnings,
  };
}

function checkCurve(g: GlobalConfig, p: { supply: bigint; totalSellA: bigint; totalFundRaisingB: bigint; totalLockedAmount: bigint; migrateType: "amm" | "cpmm" }) {
  const E = (m: string) => { throw new HttpError(409, "CURVE_PARAM", m); };
  const DEN = 1_000_000n;
  if (p.supply < g.minSupplyA * 1_000_000n) E("supply < minSupplyA·1e6");
  if ((p.supply * g.maxLockRate) / DEN < p.totalLockedAmount) E("totalLockedAmount > maxLockRate");
  if (p.totalSellA < (p.supply * g.minSellRateA) / DEN) E("totalSellA < supply·minSellRateA");
  if (p.totalFundRaisingB < g.minFundRaisingB) E(`totalFundRaisingB < minFundRaisingB(${g.minFundRaisingB})`);
  if (p.supply <= p.totalSellA + p.totalLockedAmount) E("supply ≤ totalSellA + locked");
  const migrate = p.supply - p.totalSellA - p.totalLockedAmount;
  if (migrate < (p.supply * g.minMigrateRateA) / DEN) E("migrate share < supply * minMigrateRateA");
  const liq = isqrt(migrate * p.totalFundRaisingB);
  if (p.migrateType === "cpmm" ? liq <= 100n : liq <= 1_000_000n) E("migrate LP at or below the minimum");
}
function isqrt(n: bigint) { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

// ---------- integrator lookup ----------
export async function integratorInfo(rpc: ReadRpc, addr: string, quotesFilter?: string) {
  const integrator = req(addr, "integrator");
  const c = await configCheck(rpc, integrator);
  const d = c.pdas;
  let quoteList: { mint: PublicKey; prog?: string }[];
  if (quotesFilter) quoteList = quotesFilter.split(",").filter(Boolean).map((s, i) => ({ mint: req(s, `quotes[${i}]`) }));
  else quoteList = (await quotes(rpc)).rows.map((r) => ({ mint: new PublicKey(r.quoteMint), prog: r.tokenProgram ?? undefined }));
  const vaultsPk = quoteList.map((q) => ll.platformFeeVault(d.platformConfig, q.mint));
  const [vaultAcc, ...fv] = await rpc.accounts([d.vault, ...vaultsPk]);
  const unclaimedCurve = [] as any[];
  fv.forEach((a, i) => {
    if (!a || a.data.length < 72) return;
    const amount = a.data.readBigUInt64LE(64);
    if (amount > 0n) unclaimedCurve.push({ quoteMint: quoteList[i].mint.toBase58(), platformFeeVault: vaultsPk[i].toBase58(), amount: String(amount), tokenProgram: a.owner });
  });
  const feeNfts = c.registered ? await feeNftsOf(rpc, d.vault) : [];
  return {
    integrator: integrator.toBase58(), pdas: pdaOut(d, integrator), registered: c.registered,
    configCheck: { ok: c.ok, reasons: c.reasons, ...(c.data ? {
      feeWallet: c.data.feeWallet.toBase58(), nftWallet: c.data.nftWallet.toBase58(), feeRate: String(c.data.feeRate),
      platformScale: String(c.data.platformScale), creatorScale: String(c.data.creatorScale), burnScale: String(c.data.burnScale), name: c.data.name,
    } : {}) },
    vaultLamports: vaultAcc ? vaultAcc.lamports : 0,
    quotesScanned: quoteList.length, unclaimedCurve, feeNfts,
    mode: integrator.equals(plinthTreasury()) ? "direct" : "integrator",
  };
}

async function feeNftsOf(rpc: ReadRpc, vault: PublicKey) {
  const r = await rpc.call<any>("getTokenAccountsByOwner", [vault.toBase58(), { programId: TOKEN_PROGRAM.toBase58() }, { encoding: "base64", commitment: "confirmed" }]);
  const nfts: { mint: PublicKey; account: string }[] = [];
  for (const x of r.value) {
    const b = Buffer.from(x.account.data[0], "base64");
    if (b.length >= 72 && b.readBigUInt64LE(64) === 1n) nfts.push({ mint: new PublicKey(b.subarray(0, 32)), account: x.pubkey });
  }
  if (!nfts.length) return [];
  const locks = await rpc.accounts(nfts.map((n) => ll.lockedLiquidity(n.mint)));
  const out = [] as { nftMint: string; lockedLiquidity: string; pool: string; lpMint: string; vaultNftAccount: string }[];
  nfts.forEach((n, i) => {
    const a = locks[i];
    if (!a || a.owner !== LOCK_PROGRAM.toBase58() || a.data.length < 192) return;
    out.push({ nftMint: n.mint.toBase58(), lockedLiquidity: ll.lockedLiquidity(n.mint).toBase58(), pool: new PublicKey(a.data.subarray(64, 96)).toBase58(), lpMint: new PublicKey(a.data.subarray(160, 192)).toBase58(), vaultNftAccount: n.account });
  });
  return out;
}

// ---------- claim (v1.2: plinth_split v0.2 owed pairs, Memo tail, withheld, default ALT path) ----------
type TxOut = Awaited<ReturnType<typeof compile>>;
function txItem(t: TxOut, purpose: string) { return { tx: t.tx, purpose, signers: t.signers, size: t.size }; }
const U64_MAX = 18446744073709551615n;

/** Recipient list -> owed-pair tail, build-time status, rent for new owed accounts, warnings. */
async function recipientsFor(rpc: ReadRpc, list: Recipient[], ataSizeOf: (mint: PublicKey) => number) {
  const { metas, pairs } = owedMetas(list);
  const atas = list.map((r) => ata(r.wallet, r.mint, r.prog));
  const accs = await rpc.accounts([...atas, ...pairs.map((p) => p.ata)]);
  const rent: Record<string, number> = {};
  const warnings: string[] = [];
  const recipients = [];
  for (const [i, r] of list.entries()) {
    const st = recipientStatus(accs[i], r.wallet, r.mint, r.prog);
    const pi = pairs.findIndex((p) => p.wallet.equals(r.wallet) && p.mint.equals(r.mint));
    const oa = accs[atas.length + pi];
    recipients.push({
      role: r.role, mint: r.mint.toBase58(), wallet: r.wallet.toBase58(), ata: atas[i].toBase58(), status: st.status, reason: st.reason ?? null,
      owedAuthority: pairs[pi].authority.toBase58(), owedAta: pairs[pi].ata.toBase58(), owedBalance: String(tokenAmount(oa)),
    });
    if (st.status === "owed") {
      warnings.push(`${r.role} recipient account ${short(atas[i])} cannot receive (${st.reason}): that share accrues in owed account ${short(pairs[pi].ata)}; the recipient withdraws it with POST /v1/withdraw-owed`);
      if (!oa) rent["owed:" + pairs[pi].ata.toBase58()] = await rpc.rent(ataSizeOf(r.mint));
    } else if (st.status === "memo") {
      warnings.push(`${r.role} recipient account ${short(atas[i])} requires incoming transfer memos: the program pays after a Memo CPI (the tx includes the Memo account)`);
    }
  }
  return { metas, pairs, recipients, rent, warnings };
}

export async function buildClaim(rpc: ReadRpc, body: any) {
  const payer = req(body.payer, "payer");
  const integrator = req(body.integrator, "integrator");
  const kind = oneOf(body.kind, "kind", ["curve", "lp", "withheld"], "curve");
  const c = await configCheck(rpc, integrator);
  if (!c.registered) throw new HttpError(409, "NOT_REGISTERED", "integrator config not found");
  assertOurs(c);
  const T = plinthTreasury();
  const pre: TransactionInstruction[] = [];
  const cuPrice = u64(body.computeUnitPrice, "computeUnitPrice", { optional: true });
  if (cuPrice && cuPrice > 0n) pre.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }));
  if (kind === "curve") return claimCurve(rpc, body, payer, integrator, c, T, pre);
  if (kind === "withheld") return claimWithheld(rpc, body, payer, integrator, c, T, pre);
  return claimLp(rpc, body, payer, integrator, c, T, pre);
}

async function claimCurve(rpc: ReadRpc, body: any, payer: PublicKey, integrator: PublicKey, c: any, T: PublicKey, pre: TransactionInstruction[]) {
  const quoteMint = req(body.quoteMint, "quoteMint");
  const qm = await rpc.account(quoteMint);
  if (!qm) throw new HttpError(404, "UNKNOWN_QUOTE", "quote mint not found", "quoteMint");
  const prog = new PublicKey(qm.owner);
  const qRisk = classifyMint(qm);
  const bad = unclaimableReasons(qRisk);
  if (bad.length) throw new HttpError(409, "QUOTE_UNCLAIMABLE", "a settlement tx for this quote fails on-chain now: " + bad.join(" | "), "quoteMint");
  const rs = await recipientsFor(rpc, [
    { role: "integrator", wallet: integrator, mint: quoteMint, prog },
    { role: "plinth", wallet: T, mint: quoteMint, prog },
  ], () => qRisk.ataSize);
  const tail = [...rs.metas, ...(prog.equals(TOKEN_2022_PROGRAM) ? [memoMeta()] : [])];
  const r = claimCurveIx({ caller: payer, integrator, quoteMint, quoteTokenProgram: prog, tail });
  const accs = await rpc.accounts([r.pdas.platformFeeVault, r.pdas.vaultQuoteAta, r.pdas.integratorQuoteAta, r.pdas.plinthQuoteAta]);
  const amount = tokenAmount(accs[0]) + tokenAmount(accs[1]);
  const rent: Record<string, number> = { ...rs.rent };
  const names = ["", "vaultQuoteAta", "integratorQuoteAta", "plinthQuoteAta"];
  for (let i = 1; i < 4; i++) {
    if (accs[i]) continue;
    if (i === 3 && r.pdas.plinthQuoteAta.equals(r.pdas.integratorQuoteAta)) continue; // direct launch: same ATA
    rent[names[i]] = await rpc.rent(qRisk.ataSize);
  }
  const t = await compile(rpc, payer, [...pre, r.ix]);
  const toIntegrator = integrator.equals(T) ? 0n : (amount * 7500n) / 10000n;
  return {
    ...t, txs: [txItem(t, "claim")],
    accounts: { ...pdaOut(c.pdas, integrator), quoteMint: quoteMint.toBase58(), platformFeeVault: r.pdas.platformFeeVault.toBase58(), vaultQuoteAta: r.pdas.vaultQuoteAta.toBase58(), integratorQuoteAta: r.pdas.integratorQuoteAta.toBase58(), plinthQuoteAta: r.pdas.plinthQuoteAta.toBase58(), plinthTreasury: T.toBase58(), owedPairs: rs.pairs.map((p) => ({ wallet: p.wallet.toBase58(), authority: p.authority.toBase58(), ata: p.ata.toBase58() })), memoTail: prog.equals(TOKEN_2022_PROGRAM) },
    recipients: rs.recipients,
    unclaimed: String(amount), expectedSplit: { integrator: String(toIntegrator), plinth: String(amount - toIntegrator) },
    cost: costBlock(rent, t.signers.length),
    summary: `Settles curve platform fees of ${amount} (quote ${short(quoteMint)} atomic units): integrator ${toIntegrator} / PLINTH ${amount - toIntegrator}. If a recipient account cannot receive, only that share goes to its owed account.`,
    warnings: [...(amount === 0n ? ["unclaimed balance is 0: the tx succeeds but moves nothing"] : []), ...rs.warnings, ...qRisk.warn.map((w) => "quote risk: " + w), ...qRisk.block.map((w) => "quote risk (split may drift): " + w)],
  };
}

async function claimWithheld(rpc: ReadRpc, body: any, payer: PublicKey, integrator: PublicKey, c: any, T: PublicKey, pre: TransactionInstruction[]) {
  const mint = req(body.mint, "mint");
  const mi = await rpc.account(mint);
  if (!mi) throw new HttpError(404, "UNKNOWN_QUOTE", "mint not found", "mint");
  if (mi.owner !== TOKEN_2022_PROGRAM.toBase58()) throw new HttpError(409, "NOT_TOKEN_2022", "withheld settlement works only for Token-2022 mints (on-chain error 6015)", "mint");
  const risk = classifyMint(mi);
  const hook = risk.block.filter((b) => b.startsWith("TRANSFER_HOOK:") || b.startsWith("NON_TRANSFERABLE") || b.startsWith("PAUSED"));
  if (hook.length) throw new HttpError(409, "QUOTE_UNCLAIMABLE", "a settlement tx for this mint fails on-chain: " + hook.join(" | "), "mint");
  const fc = mintFeeConfig(mi);
  if (!fc) throw new HttpError(409, "NOT_OUR_FEE_MINT", "the mint has no transfer fee extension (TransferFeeConfig)", "mint");
  if (fc.withdrawWithheldAuthority !== c.pdas.vault.toBase58()) throw new HttpError(409, "NOT_OUR_FEE_MINT", `withdraw_withheld_authority (${fc.withdrawWithheldAuthority}) is not this integrator's vault`, "mint");
  let pool = pubkey(body.pool, "pool", { optional: true });
  if (!pool) pool = ll.pool(mint, pubkey(body.quoteMint, "quoteMint", { optional: true }) ?? WSOL_MINT);
  const pa = await rpc.account(pool);
  if (!pa || pa.owner !== LAUNCHLAB.toBase58()) throw new HttpError(404, "BAD_INPUT", "LaunchLab pool not found (check quoteMint or pool)", "pool");
  const lp = decodePoolState(pa.data);
  if (!lp.platformId.equals(c.pdas.platformConfig)) throw new HttpError(409, "FAKE_OR_FOREIGN_CONFIG", "this pool's platform_config is not this integrator's config");
  if (!lp.mintA.equals(mint)) throw new HttpError(409, "BAD_INPUT", "this pool's base mint differs from mint", "mint");
  const P = TOKEN_2022_PROGRAM;
  const rs = await recipientsFor(rpc, [
    { role: "creator", wallet: lp.creator, mint, prog: P },
    { role: "integrator", wallet: integrator, mint, prog: P },
    { role: "plinth", wallet: T, mint, prog: P },
  ], () => risk.ataSize);
  const r = claimWithheldIx({ caller: payer, integrator, launchlabPool: pool, creator: lp.creator, mint, tail: [...rs.metas, memoMeta()] });
  // source candidates: LaunchLab base vault + top 20 holders + requested sources (<= 20)
  const extra = Array.isArray(body.sources) ? body.sources.slice(0, 20).map((s: unknown, i: number) => req(s, `sources[${i}]`)) : [];
  if (Array.isArray(body.sources) && body.sources.length > 20) throw new HttpError(400, "BAD_INPUT", "sources must have at most 20 entries", "sources");
  let largest: PublicKey[] = [];
  try { largest = ((await rpc.call<any>("getTokenLargestAccounts", [mint.toBase58(), { commitment: "confirmed" }])).value ?? []).map((x: any) => new PublicKey(x.address)); } catch { largest = []; }
  const cand: PublicKey[] = [];
  const seen = new Set<string>();
  for (const k of [ll.poolVault(pool, mint), r.pdas.vaultMintAta, ...largest, ...extra]) { if (!seen.has(k.toBase58())) { seen.add(k.toBase58()); cand.push(k); } }
  const ca = await rpc.accounts(cand);
  const withheld = cand.map((k, i) => ({ k, w: ca[i] && ca[i]!.owner === P.toBase58() && ca[i]!.data.subarray(0, 32).equals(mint.toBuffer()) ? accountWithheld(ca[i]) : 0n }))
    .filter((x) => x.w > 0n).sort((a, b) => (b.w > a.w ? 1 : b.w < a.w ? -1 : 0));
  let n = withheld.length;
  let t: TxOut;
  for (;;) {
    const ixs = [...pre, ...(n > 0 ? [harvestIx(mint, withheld.slice(0, n).map((x) => x.k))] : []), r.ix];
    try { t = await compile(rpc, payer, ixs); if (t.size <= MAX_TX) break; } catch { /* too large */ }
    if (n === 0) throw new HttpError(409, "NEED_LOOKUP_TABLE", "claim_withheld tx exceeds 1232 B even without sources");
    n--;
  }
  const harvestable = withheld.slice(0, n).reduce((a, x) => a + x.w, 0n);
  const d = fc.withheldAmount + harvestable;
  const cr = d / 2n, rest = d - cr;
  const integ = integrator.equals(T) ? 0n : (rest * 7500n) / 10000n;
  const rent: Record<string, number> = { ...rs.rent };
  const ex = await rpc.accounts([r.pdas.vaultMintAta, r.pdas.creatorAta, r.pdas.integratorAta, r.pdas.plinthAta]);
  ["vaultMintAta", "creatorAta", "integratorAta", "plinthAta"].forEach((nm, i) => { if (!ex[i] && !(i === 3 && r.pdas.plinthAta.equals(r.pdas.integratorAta))) rent[nm] = 0; });
  for (const k of Object.keys(rent)) if (rent[k] === 0) rent[k] = await rpc.rent(risk.ataSize);
  return {
    ...t!, txs: [txItem(t!, "claim")],
    accounts: { ...pdaOut(c.pdas, integrator), mint: mint.toBase58(), launchlabPool: pool.toBase58(), creator: lp.creator.toBase58(), vaultMintAta: r.pdas.vaultMintAta.toBase58(), plinthTreasury: T.toBase58(), owedPairs: rs.pairs.map((p) => ({ wallet: p.wallet.toBase58(), authority: p.authority.toBase58(), ata: p.ata.toBase58() })), harvestSources: withheld.slice(0, n).map((x) => x.k.toBase58()) },
    recipients: rs.recipients,
    expected: { withheldInMint: String(fc.withheldAmount), harvestable: String(harvestable), sourcesUsed: n, sourcesWithWithheld: withheld.length, d: String(d), creator: String(cr), integrator: String(integ), plinth: String(rest - integ) },
    cost: costBlock(rent, t!.signers.length),
    summary: `Harvests ${d} of withheld transfer fees (mint ${fc.withheldAmount} + ${n} sources ${harvestable}) and splits it: creator ${cr} / integrator ${integ} / PLINTH ${rest - integ}. Payout transfers also pay the transfer fee, so the amounts received are smaller by that fee.`,
    warnings: [...(d === 0n ? ["nothing withheld to harvest: the tx succeeds but moves nothing"] : []), ...(withheld.length > n ? [`only ${n} of ${withheld.length} accounts with withheld fees fit in this tx; call again to harvest the rest`] : []), ...rs.warnings],
  };
}

async function claimLp(rpc: ReadRpc, body: any, payer: PublicKey, integrator: PublicKey, c: any, T: PublicKey, pre: TransactionInstruction[]) {
  const poolIn = req(body.pool, "pool");
  const nfts = await feeNftsOf(rpc, c.pdas.vault);
  let entry = nfts.find((n) => n.pool === poolIn.toBase58());
  const pin = await rpc.account(poolIn);
  if (!entry && pin && pin.owner === LAUNCHLAB.toBase58()) {
    const lp0 = decodePoolState(pin.data);
    const cpAccs = await rpc.accounts(nfts.map((n) => n.pool));
    entry = nfts.find((n, i) => { const a = cpAccs[i]; if (!a) return false; const m0 = a.data.subarray(168, 200), m1 = a.data.subarray(200, 232); return (m0.equals(lp0.mintA.toBuffer()) && m1.equals(lp0.mintB.toBuffer())) || (m1.equals(lp0.mintA.toBuffer()) && m0.equals(lp0.mintB.toBuffer())); });
  }
  if (!entry) throw new HttpError(404, "BAD_INPUT", "the vault does not hold this pool's Fee Key NFT", "pool");
  const cp = await rpc.account(entry.pool);
  if (!cp || cp.owner !== CPMM_PROGRAM.toBase58()) throw new HttpError(404, "BAD_INPUT", "CPMM pool not found", "pool");
  const b = cp.data;
  const mint0 = new PublicKey(b.subarray(168, 200)), mint1 = new PublicKey(b.subarray(200, 232));
  const prog0 = new PublicKey(b.subarray(232, 264)), prog1 = new PublicKey(b.subarray(264, 296));
  const [mi0, mi1] = await rpc.accounts([mint0, mint1]);
  const k0 = classifyMint(mi0), k1 = classifyMint(mi1);
  const badLp = [...unclaimableReasons(k0), ...unclaimableReasons(k1)];
  if (badLp.length) throw new HttpError(409, "QUOTE_UNCLAIMABLE", "a settlement tx for this pool's tokens fails on-chain now: " + badLp.join(" | "), "pool");
  const cands = [ll.pool(mint0, mint1), ll.pool(mint1, mint0)];
  const la = await rpc.accounts(cands);
  const li = la.findIndex((a) => a && a.owner === LAUNCHLAB.toBase58());
  if (li < 0) throw new HttpError(404, "BAD_INPUT", "matching LaunchLab pool not found", "pool");
  const lp = decodePoolState(la[li]!.data);
  if (!lp.platformId.equals(c.pdas.platformConfig)) throw new HttpError(409, "FAKE_OR_FOREIGN_CONFIG", "this pool's platform_config is not this integrator's config");
  const sizeOf = (m: PublicKey) => (m.equals(mint0) ? k0.ataSize : k1.ataSize);
  const rs = await recipientsFor(rpc, [
    { role: "creator", wallet: lp.creator, mint: mint0, prog: prog0 }, { role: "creator", wallet: lp.creator, mint: mint1, prog: prog1 },
    { role: "integrator", wallet: integrator, mint: mint0, prog: prog0 }, { role: "integrator", wallet: integrator, mint: mint1, prog: prog1 },
    { role: "plinth", wallet: T, mint: mint0, prog: prog0 }, { role: "plinth", wallet: T, mint: mint1, prog: prog1 },
  ], sizeOf);
  const r = claimLpIx({ caller: payer, integrator, launchlabPool: cands[li], creator: lp.creator, feeNftMint: new PublicKey(entry.nftMint), cpmmPool: new PublicKey(entry.pool), lpMint: new PublicKey(b.subarray(136, 168)), mint0, mint1, prog0, prog1, token0Vault: new PublicKey(b.subarray(72, 104)), token1Vault: new PublicKey(b.subarray(104, 136)), tail: rs.metas });
  // [measured] the first claim_lp uses about 216k CU. One extra non-builtin instruction (memo "plinth") raises the default tx budget to 400k (same as v1.1).
  const ixs = [...pre, r.ix, new TransactionInstruction({ programId: MEMO_PROGRAM, keys: [], data: Buffer.from("plinth", "utf8") })];
  const altAddrs = lpAltAddresses(rs.pairs);
  const warnings: string[] = [...rs.warnings];
  const rent: Record<string, number> = { ...rs.rent, atasUpTo8: 4 * (await rpc.rent(k0.ataSize)) + 4 * (await rpc.rent(k1.ataSize)) };
  let txs: { tx: string; purpose: string; signers: string[]; size: number }[] = [];
  let t: TxOut | undefined;
  let lookupTables: Record<string, string[]> = {};
  const given = pubkey(body.lookupTable, "lookupTable", { optional: true }) ?? (process.env.PLINTH_LP_ALT ? new PublicKey(process.env.PLINTH_LP_ALT) : undefined);
  if (given) {
    const a = await rpc.account(given);
    if (!a || a.owner !== AddressLookupTableProgram.programId.toBase58()) throw new HttpError(404, "BAD_INPUT", "lookupTable account not found", "lookupTable");
    const alt = new AddressLookupTableAccount({ key: given, state: AddressLookupTableAccount.deserialize(a.data) });
    try { const tt = await compile(rpc, payer, ixs, [alt]); if (tt.size <= MAX_TX) { t = tt; lookupTables = { [given.toBase58()]: alt.state.addresses.map(String) }; } } catch { /* too large */ }
    if (!t) warnings.push(`the given lookupTable ${short(given)} still exceeds 1232 B (it may be a v1.1 table without owed-pair addresses); switched to the 2-tx path that creates a pool-specific table`);
  }
  if (!t) {
    // 1 tx if it fits without a lookup table (usually not, because of the owed pairs)
    try { const tt = await compile(rpc, payer, ixs); if (tt.size <= MAX_TX) t = tt; } catch { /* too large */ }
  }
  if (t) txs = [txItem(t, "claim")];
  else {
    const slot = await recentSlot(rpc);
    const [create, altKey] = AddressLookupTableProgram.createLookupTable({ authority: payer, payer, recentSlot: slot });
    const extend = AddressLookupTableProgram.extendLookupTable({ lookupTable: altKey, authority: payer, payer, addresses: altAddrs });
    const t0 = await compile(rpc, payer, [create, extend]);
    const alt = new AddressLookupTableAccount({ key: altKey, state: { deactivationSlot: U64_MAX, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: payer, addresses: altAddrs } });
    t = await compile(rpc, payer, ixs, [alt]);
    if (t.size > MAX_TX) throw new HttpError(409, "NEED_LOOKUP_TABLE", `claim_lp tx ${t.size} B > 1232 (even with a pool-specific table)`);
    txs = [txItem(t0, "alt"), txItem(t, "claim")];
    lookupTables = { [altKey.toBase58()]: altAddrs.map(String) };
    rent.lookupTable = await rpc.rent(56 + 32 * altAddrs.length);
    warnings.push(`creates lookup table ${short(altKey)}: send txs[0] (alt), and after it confirms send txs[1] (claim). For later claims pass lookupTable=${altKey.toBase58()} to get a single tx`);
  }
  return {
    ...t, txs, lookupTables,
    accounts: { ...pdaOut(c.pdas, integrator), cpmmPool: entry.pool, launchlabPool: cands[li].toBase58(), creator: lp.creator.toBase58(), feeNftMint: entry.nftMint, lockedLiquidity: entry.lockedLiquidity, mint0: mint0.toBase58(), mint1: mint1.toBase58(), lookupTable: Object.keys(lookupTables)[0] ?? null, owedPairs: rs.pairs.map((p) => ({ wallet: p.wallet.toBase58(), mint: p.mint.toBase58(), authority: p.authority.toBase58(), ata: p.ata.toBase58() })) },
    recipients: rs.recipients,
    cost: costBlock(rent, txs.reduce((a, x) => a + x.signers.length, 0)),
    summary: `Settles graduated LP fees: per token, creator 50 %, the rest integrator 75 % / PLINTH 25 %. Shares for recipient accounts that cannot receive go to owed accounts (the ATA rent in cost is an upper bound).`,
    warnings: [...warnings, ...[...new Set([...k0.warn, ...k1.warn, ...k0.block, ...k1.block])].map((w) => "token risk: " + w)],
  };
}

async function recentSlot(rpc: ReadRpc): Promise<number> {
  // recentSlot must be in SlotHashes. On a local validator finalized = the current slot, which may not be there yet, so the newest SlotHashes entry is used.
  const sh = await rpc.account("SysvarS1otHashes111111111111111111111111111");
  return sh && sh.data.length >= 16 && sh.data.readBigUInt64LE(0) > 0n ? Number(sh.data.readBigUInt64LE(8)) : await rpc.call<number>("getSlot", [{ commitment: "finalized" }]);
}

/** Lookup-table creation tx for claim_lp (owned and paid by the caller). With pool+integrator it is pool-specific (11 static + owed pairs). */
export async function buildAlt(rpc: ReadRpc, body: any) {
  const payer = req(body.payer, "payer");
  let addrs = lpStaticAddresses();
  if (body.pool !== undefined || body.integrator !== undefined) {
    const integrator = req(body.integrator, "integrator");
    const pool = req(body.pool, "pool");
    // recipients are resolved the same way as in the claim builder (the tx is discarded, only the table contents are used)
    const probe = await buildClaim(rpc, { payer: payer.toBase58(), integrator: integrator.toBase58(), kind: "lp", pool: pool.toBase58() });
    addrs = lpAltAddresses(probe.accounts.owedPairs.map((p: any) => ({ authority: new PublicKey(p.authority), ata: new PublicKey(p.ata) })));
  }
  const slot = await recentSlot(rpc);
  const [create, alt] = AddressLookupTableProgram.createLookupTable({ authority: payer, payer, recentSlot: slot });
  const extend = AddressLookupTableProgram.extendLookupTable({ lookupTable: alt, authority: payer, payer, addresses: addrs });
  const t = await compile(rpc, payer, [create, extend]);
  return { ...t, txs: [txItem(t, "alt")], lookupTables: { [alt.toBase58()]: addrs.map(String) }, accounts: { lookupTable: alt.toBase58(), addresses: addrs.map(String) }, cost: costBlock({ lookupTable: await rpc.rent(56 + 32 * addrs.length) }, t.signers.length), summary: `Creates an address lookup table for claim_lp (${addrs.length} addresses; owner and payer ${short(payer)}). From the slot after it confirms, pass it to /v1/claim as lookupTable.`, warnings: [] as string[] };
}

// ---------- withdraw-owed (v1.2) ----------
export async function buildWithdrawOwed(rpc: ReadRpc, body: any) {
  const recipient = req(body.recipient, "recipient");
  const mint = req(body.mint, "mint");
  const mi = await rpc.account(mint);
  if (!mi) throw new HttpError(404, "UNKNOWN_QUOTE", "mint not found", "mint");
  if (mi.owner !== TOKEN_PROGRAM.toBase58() && mi.owner !== TOKEN_2022_PROGRAM.toBase58()) throw new HttpError(409, "BAD_INPUT", "not a token-program mint", "mint");
  const prog = new PublicKey(mi.owner);
  const risk = classifyMint(mi);
  const hook = risk.block.filter((b) => b.startsWith("TRANSFER_HOOK:") || b.startsWith("NON_TRANSFERABLE") || b.startsWith("PAUSED"));
  if (hook.length) throw new HttpError(409, "QUOTE_UNCLAIMABLE", "a withdrawal tx for this mint fails on-chain: " + hook.join(" | "), "mint");
  const oa = owedAuthority(recipient, mint), oata = ata(oa, mint, prog);
  const explicit = pubkey(body.destination, "destination", { optional: true });
  const dest = explicit ?? ata(recipient, mint, prog);
  const [oAcc, dAcc] = await rpc.accounts([oata, dest]);
  if (!oAcc) throw new HttpError(404, "NO_OWED", `owed account ${oata.toBase58()} does not exist (nothing was ever kept)`);
  const ixs: TransactionInstruction[] = [];
  const cuPrice = u64(body.computeUnitPrice, "computeUnitPrice", { optional: true });
  if (cuPrice && cuPrice > 0n) ixs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice }));
  let created = false;
  const rent: Record<string, number> = {};
  if (!dAcc) {
    if (explicit && !explicit.equals(ata(recipient, mint, prog))) throw new HttpError(409, "BAD_DESTINATION", "destination account not found (a non-ATA destination must be created first)", "destination");
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(recipient, dest, recipient, mint, prog));
    created = true; rent.destinationAta = await rpc.rent(risk.ataSize);
  } else {
    const st = recipientStatus(dAcc, recipient, mint, prog);
    if (st.status === "owed") throw new HttpError(409, "BAD_DESTINATION", `the destination must be owned by the recipient, have the same mint and not be frozen (${st.reason}, on-chain error 6016)`, "destination");
  }
  const amount = tokenAmount(oAcc);
  const w = withdrawOwedIx({ recipient, mint, tokenProgram: prog, destination: dest, memo: prog.equals(TOKEN_2022_PROGRAM) });
  ixs.push(w.ix);
  const t = await compile(rpc, recipient, ixs);
  return {
    ...t, txs: [txItem(t, "withdraw")],
    accounts: { plinthSplit: splitProgramId().toBase58(), recipient: recipient.toBase58(), mint: mint.toBase58(), tokenProgram: prog.toBase58() },
    owed: { authority: oa.toBase58(), ata: oata.toBase58(), amount: String(amount) }, destination: dest.toBase58(), destinationCreated: created,
    cost: costBlock(rent, t.signers.length),
    summary: `Withdraws the owed ${amount} (mint ${short(mint)}) to ${short(dest)}. Recipient ${short(recipient)} signs and pays the fee.`,
    warnings: [...(amount === 0n ? ["owed balance is 0: the tx succeeds but moves nothing"] : [])],
  };
}

export async function owedOf(rpc: ReadRpc, addr: string, mintsCsv: string | null) {
  const recipient = req(addr, "recipient");
  if (!mintsCsv) throw new HttpError(400, "BAD_INPUT", "mints is required (comma-separated, <= 100)", "mints");
  const mints = mintsCsv.split(",").filter(Boolean).map((s, i) => req(s, `mints[${i}]`));
  if (mints.length > 100) throw new HttpError(400, "BAD_INPUT", "mints must have at most 100 entries", "mints");
  const mi = await rpc.accounts(mints);
  const rows: { mint: string; tokenProgram: string; owedAuthority: string; owedAta: string }[] = [];
  mints.forEach((m, i) => { const a = mi[i]; if (!a || (a.owner !== TOKEN_PROGRAM.toBase58() && a.owner !== TOKEN_2022_PROGRAM.toBase58())) return; const p = new PublicKey(a.owner); const oa = owedAuthority(recipient, m); rows.push({ mint: m.toBase58(), tokenProgram: a.owner, owedAuthority: oa.toBase58(), owedAta: ata(oa, m, p).toBase58() }); });
  const oas = await rpc.accounts(rows.map((r) => r.owedAta));
  return { recipient: recipient.toBase58(), owed: rows.map((r, i) => (oas[i] ? { ...r, amount: String(tokenAmount(oas[i])) } : null)).filter(Boolean) };
}

export function health(rpcUrl: string) {
  const s = splitIdl();
  return {
    ok: true, version: VERSION,
    programs: { launchlab: LAUNCHLAB.toBase58(), lock: LOCK_PROGRAM.toBase58(), cpmm: CPMM_PROGRAM.toBase58(), plinthSplit: splitProgramId().toBase58() },
    plinthTreasury: plinthTreasury().toBase58(), splitIdlSource: s.source, splitIdlVersion: s.idl.version ?? null,
    rpc: rpcUrl.replace(/\?.*$/, ""), serverWallet: null,
  };
}
