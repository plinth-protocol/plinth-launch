// Exact per-instruction allowlist (fix for audit H1).
// The SDK rebuilds, from the caller's own inputs, the list of instructions the
// transaction is allowed to contain, and matches the API's transaction against it
// instruction by instruction: program, discriminator/data, every account position,
// and the message-level signer/writable flags. Anything else is refused.
import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  CPMM_PROGRAM_ID,
  LAUNCHLAB_PROGRAM_ID,
  LOCK_CPMM_PROGRAM_ID,
  MEMO_PROGRAM_ID,
  METADATA_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  WSOL_MINT,
} from "./constants.js";
import { deriveIntegratorPdas } from "./pda.js";
import { TxVerificationError } from "./verify.js";
import {
  ata,
  CPMM_AUTHORITY,
  CPSWAP_CONFIG,
  ll,
  LL_DISC,
  LOCK_AUTHORITY,
  owedAuthority,
  Reader,
  registerData,
  RENT_SYSVAR,
  u32le,
  u64le,
} from "./layout.js";

export class PolicyError extends TxVerificationError {}

type Binds = Record<string, string>;
type Slot =
  | { key: string; s?: boolean; w?: boolean }
  | { bind: string; oneOf?: string[]; derive?: (b: Binds) => string[]; check?: (a: string, b: Binds) => string | null; s?: boolean; w?: boolean };
interface Tpl {
  label: string;
  program: string;
  accounts: Slot[];
  /** returns null if ok, else a reason */
  data: (d: Uint8Array, b: Binds) => string | null;
  optional?: boolean;
  /** variable trailing accounts after the fixed `accounts` (v0.2 owed pairs, Memo, Harvest sources) */
  tail?: (b: Binds) => TailSpec;
}
/** Trailing accounts. `pairs`: every (owed_authority, owed_ata) pair exactly once, any order, each pair adjacent
 *  (the program finds them by PDA). `memo`: one optional Memo program account at the very end.
 *  `free`: 1..max arbitrary writable non-signer accounts not in `forbid` (Token-2022 Harvest sources). */
interface TailSpec {
  pairs?: [string, string][];
  memo?: boolean;
  free?: { min: number; max: number; forbid: string[] };
}
type Flag = { a: string; s: boolean; w: boolean };

function matchTail(spec: TailSpec, tail: string[], out: Flag[]): string | null {
  let rest = tail;
  if (spec.free) {
    if (rest.length < spec.free.min || rest.length > spec.free.max) return `harvest source count ${rest.length} not in ${spec.free.min}..${spec.free.max}`;
    for (const a of rest) {
      if (spec.free.forbid.includes(a)) return `account ${a} not allowed as a harvest source`;
      out.push({ a, s: false, w: true });
    }
    return null;
  }
  if (spec.memo && rest.length && rest[rest.length - 1] === MEMO_PROGRAM_ID) {
    out.push({ a: MEMO_PROGRAM_ID, s: false, w: false });
    rest = rest.slice(0, -1);
  }
  const want = [...new Map((spec.pairs ?? []).map((x) => [`${x[0]}|${x[1]}`, x])).values()]; // same (recipient, mint) once
  if (rest.length !== want.length * 2) return `trailing account count ${rest.length} != ${want.length * 2} (owed pairs${spec.memo ? " + optional Memo" : ""})`;
  const left = new Set(want.map(([x, y]) => `${x}|${y}`));
  for (let i = 0; i < rest.length; i += 2) {
    const k = `${rest[i]}|${rest[i + 1]}`;
    if (!left.delete(k)) return `trailing accounts ${i}..${i + 1} are not an expected owed pair`;
    out.push({ a: rest[i], s: false, w: false }, { a: rest[i + 1], s: false, w: true });
  }
  return null;
}

const K = (key: string, s = false, w = false): Slot => ({ key, s, w });
const exact = (want: Buffer) => (d: Uint8Array) => (Buffer.from(d).equals(want) ? null : `data ${Buffer.from(d).toString("hex")} != ${want.toString("hex")}`);
const TOKEN_PROGS = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

export const MAX_CU_LIMIT = 1_400_000;
export const MAX_CU_PRICE = 50_000_000n; // microlamports per CU

// ---------------- message helpers ----------------

export interface ResolvedTx {
  keys: string[];
  signer: boolean[];
  writable: boolean[];
  nStatic: number;
}

/** Resolves static + lookup-table keys. Lookups need their contents (fail closed otherwise). */
export function resolveKeys(tx: VersionedTransaction, lookupTables: Record<string, string[]> = {}): ResolvedTx {
  const msg = tx.message;
  const st = msg.staticAccountKeys.map((k) => k.toBase58());
  const h = msg.header;
  const n = st.length;
  const signer = st.map((_, i) => i < h.numRequiredSignatures);
  const writable = st.map((_, i) =>
    i < h.numRequiredSignatures ? i < h.numRequiredSignatures - h.numReadonlySignedAccounts : i < n - h.numReadonlyUnsignedAccounts,
  );
  const wl: string[] = [];
  const rl: string[] = [];
  for (const l of msg.addressTableLookups) {
    const t = lookupTables[l.accountKey.toBase58()];
    if (!t) throw new PolicyError(`lookup table ${l.accountKey.toBase58()} contents not provided; refused`);
    for (const i of l.writableIndexes) {
      if (i >= t.length) throw new PolicyError("lookup index out of range");
      wl.push(t[i]);
    }
    for (const i of l.readonlyIndexes) {
      if (i >= t.length) throw new PolicyError("lookup index out of range");
      rl.push(t[i]);
    }
  }
  const keys = [...st, ...wl, ...rl];
  if (new Set(keys).size !== keys.length) throw new PolicyError("duplicate account keys in message");
  return {
    keys,
    signer: [...signer, ...wl.map(() => false), ...rl.map(() => false)],
    writable: [...writable, ...wl.map(() => true), ...rl.map(() => false)],
    nStatic: n,
  };
}

export interface MatchReport {
  matched: string[];
  binds: Binds;
  signers: string[];
}

/** Matches instructions in order against templates (optional ones may be skipped). */
export function matchTemplates(tx: VersionedTransaction, tpls: Tpl[], lookupTables?: Record<string, string[]>): MatchReport {
  const r = resolveKeys(tx, lookupTables);
  const ixs = tx.message.compiledInstructions;
  const binds: Binds = {};
  const expSigner = new Set<string>();
  const expWritable = new Set<string>();
  const used = new Set<string>();
  const matched: string[] = [];
  let t = 0;
  for (let i = 0; i < ixs.length; i++) {
    const ix = ixs[i];
    if (ix.programIdIndex >= r.nStatic) throw new PolicyError("program id loaded from a lookup table; refused");
    const program = r.keys[ix.programIdIndex];
    const accts = ix.accountKeyIndexes.map((k) => {
      if (k >= r.keys.length) throw new PolicyError("account index out of range");
      return r.keys[k];
    });
    let ok = false;
    const reasons: string[] = [];
    while (t < tpls.length) {
      const tp = tpls[t];
      const flags: Flag[] = [];
      const why = tryMatch(tp, program, accts, ix.data, binds, flags);
      if (why === null) {
        for (const [j, sl] of tp.accounts.entries()) {
          if (sl.s) expSigner.add(accts[j]);
          if (sl.w) expWritable.add(accts[j]);
          used.add(accts[j]);
        }
        for (const f of flags) {
          if (f.s) expSigner.add(f.a);
          if (f.w) expWritable.add(f.a);
          used.add(f.a);
        }
        used.add(program);
        matched.push(tp.label);
        t++;
        ok = true;
        break;
      }
      reasons.push(`${tp.label}: ${why}`);
      if (!tp.optional) break;
      t++;
    }
    if (!ok) throw new PolicyError(`instruction #${i} (program ${program}) not allowed here: ${reasons.join(" | ") || "no more instructions expected"}`);
  }
  for (; t < tpls.length; t++) if (!tpls[t].optional) throw new PolicyError(`required instruction missing: ${tpls[t].label}`);
  // the fee payer (account 0) is always a writable signer at message level
  expSigner.add(r.keys[0]);
  expWritable.add(r.keys[0]);

  for (let i = 0; i < r.keys.length; i++) {
    const k = r.keys[i];
    if (!used.has(k)) throw new PolicyError(`unreferenced account in message: ${k}`);
    if (r.signer[i] !== expSigner.has(k)) throw new PolicyError(`signer flag mismatch for ${k}`);
    if (r.writable[i] !== expWritable.has(k)) throw new PolicyError(`writable flag mismatch for ${k}`);
  }
  return { matched, binds, signers: r.keys.filter((_, i) => r.signer[i]) };
}

function tryMatch(tp: Tpl, program: string, accts: string[], data: Uint8Array, binds: Binds, flags: Flag[] = []): string | null {
  if (program !== tp.program) return `program ${program} != ${tp.program}`;
  if (tp.tail ? accts.length < tp.accounts.length : accts.length !== tp.accounts.length) return `account count ${accts.length} != ${tp.accounts.length}`;
  const local: Binds = { ...binds };
  try {
  for (let j = 0; j < tp.accounts.length; j++) {
    const sl = tp.accounts[j];
    const a = accts[j];
    if ("key" in sl) {
      if (a !== sl.key) return `account ${j} ${a} != ${sl.key}`;
    } else {
      if (sl.oneOf && !sl.oneOf.includes(a)) return `account ${j} ${a} not in allowed set`;
      if (sl.derive) {
        const c = sl.derive(local);
        if (!c.includes(a)) return `account ${j} ${a} is not the derived address`;
      }
      if (sl.check) {
        const c = sl.check(a, local);
        if (c) return `account ${j}: ${c}`;
      }
      if (local[sl.bind] !== undefined && local[sl.bind] !== a) return `account ${j} inconsistent with ${sl.bind}`;
      local[sl.bind] = a;
    }
  }
  } catch (e) {
    return `account check failed: ${(e as Error).message}`;
  }
  let why: string | null;
  try {
    why = tp.tail ? matchTail(tp.tail(local), accts.slice(tp.accounts.length), flags) : null;
    if (!why) why = tp.data(data, local);
  } catch (e) {
    why = `data: ${(e as Error).message}`;
  }
  if (why) return why;
  Object.assign(binds, local);
  return null;
}

// ---------------- instruction templates ----------------

function cuLimitTpl(): Tpl {
  return {
    label: "ComputeBudget.SetComputeUnitLimit",
    program: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    optional: true,
    data: (d) => (d.length === 5 && d[0] === 2 && Buffer.from(d).readUInt32LE(1) <= MAX_CU_LIMIT ? null : "bad SetComputeUnitLimit"),
  };
}
function cuPriceTpl(price: bigint | undefined): Tpl {
  return {
    label: "ComputeBudget.SetComputeUnitPrice",
    program: COMPUTE_BUDGET_PROGRAM_ID,
    accounts: [],
    optional: true,
    data: (d) =>
      price !== undefined && price > 0n && price <= MAX_CU_PRICE && Buffer.from(d).equals(Buffer.concat([Buffer.from([3]), u64le(price)]))
        ? null
        : "compute unit price not requested by caller or differs",
  };
}

export function registerTpl(programId: string, payer: string, integrator: string, meta: { name?: string; web?: string; img?: string } = {}, optional = false): Tpl {
  const d = deriveIntegratorPdas(programId, integrator);
  const signs = payer === integrator;
  const want = registerData(signs, meta.name, meta.web, meta.img);
  return {
    label: "plinth_split.register",
    program: programId,
    optional,
    accounts: [K(payer, true, true), K(integrator, signs, false), K(d.admin, false, true), K(d.vault), K(d.state, false, true), K(d.platformConfig, false, true), K(CPSWAP_CONFIG), K(SYSTEM_PROGRAM_ID), K(LAUNCHLAB_PROGRAM_ID)],
    data: exact(want),
  };
}

function ataIdemTpl(label: string, payer: string, owner: string, mint: string, tokenProgram: Slot, optional = false): Tpl {
  const bindName = `ata:${label}`;
  const tp: Slot =
    "key" in tokenProgram
      ? tokenProgram
      : { ...tokenProgram, check: (a, b) => (ata(owner, mint, a) === b[bindName] ? null : "token program does not match the ATA") };
  return {
    label,
    program: ATA_PROGRAM_ID,
    optional,
    accounts: [
      K(payer, true, true),
      {
        bind: bindName,
        w: true,
        derive: (b) => {
          if ("key" in tokenProgram) return [ata(owner, mint, tokenProgram.key)];
          const bound = b[tokenProgram.bind];
          return bound ? [ata(owner, mint, bound)] : TOKEN_PROGS.map((p) => ata(owner, mint, p));
        },
      },
      K(owner),
      K(mint),
      K(SYSTEM_PROGRAM_ID),
      tp,
    ],
    data: exact(Buffer.from([1])),
  };
}

export interface LaunchSpec {
  programId: string;
  payer: string;
  creator: string;
  integrator: string; // resolved: input or treasury
  baseMint: string;
  quoteMint: string;
  globalConfig?: string;
  name: string;
  symbol: string;
  uri: string;
  curve?: { supply?: string; totalSellA?: string; totalFundRaisingB?: string; migrateType?: "cpmm" | "amm" };
  vesting?: { totalLockedAmount?: string; cliffPeriod?: string; unlockPeriod?: string };
  creatorFeeOn?: "quote" | "both";
  initialBuy?: { amountIn: string; slippageBps?: number };
  platformMetaName?: string;
  computeUnitPrice?: string;
}

const DEFAULT_SUPPLY = 1_000_000_000_000_000n;
const DEFAULT_SELL = 793_100_000_000_000n;
const DEFAULT_FUND: Record<string, bigint> = {
  [WSOL_MINT]: 85_000_000_000n,
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 12_500_000_000n,
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: 12_500_000_000n,
};

function initV2Data(s: LaunchSpec, notes: string[]) {
  return (d: Uint8Array): string | null => {
    const r = new Reader(d);
    if (r.hex(8) !== LL_DISC.initialize_v2) return "not initialize_v2";
    if (r.u8() !== 6) return "decimals != 6";
    if (r.str() !== s.name) return "name differs from input";
    if (r.str() !== s.symbol) return "symbol differs from input";
    if (r.str() !== s.uri) return "uri differs from input";
    if (r.u8() !== 0) return "curve kind != constant";
    const supply = r.u64(), sell = r.u64(), fund = r.u64(), mt = r.u8();
    const want = (v: string | undefined, dflt: bigint | undefined, got: bigint, name: string) => {
      if (v !== undefined) return BigInt(v) === got ? null : `${name} differs from input`;
      if (dflt !== undefined) return dflt === got ? null : `${name} ${got} differs from default ${dflt}; pass it explicitly`;
      notes.push(`${name} ${got} chosen by API (no default for this quote)`);
      return null;
    };
    const e =
      want(s.curve?.supply, DEFAULT_SUPPLY, supply, "curve.supply") ??
      want(s.curve?.totalSellA, DEFAULT_SELL, sell, "curve.totalSellA") ??
      want(s.curve?.totalFundRaisingB, DEFAULT_FUND[s.quoteMint], fund, "curve.totalFundRaisingB");
    if (e) return e;
    if (mt !== ((s.curve?.migrateType ?? "cpmm") === "amm" ? 0 : 1)) return "migrateType differs";
    const v = [r.u64(), r.u64(), r.u64()];
    const vin = [s.vesting?.totalLockedAmount, s.vesting?.cliffPeriod, s.vesting?.unlockPeriod].map((x) => BigInt(x ?? 0));
    if (v.some((x, i) => x !== vin[i])) return "vesting differs from input";
    if (r.u8() !== ((s.creatorFeeOn ?? "quote") === "both" ? 1 : 0)) return "creatorFeeOn differs";
    return r.end() ? null : "trailing data";
  };
}

/**
 * Templates for a launch tx. purpose "launch" = the tx carrying initialize_v2
 * (register optional in front); "register" = the first tx of a 2-tx split.
 */
export function launchTemplates(s: LaunchSpec, purpose: "launch" | "register", notes: string[] = []): Tpl[] {
  const pdas = deriveIntegratorPdas(s.programId, s.integrator);
  const cu = s.computeUnitPrice !== undefined ? BigInt(s.computeUnitPrice) : undefined;
  const reg = registerTpl(s.programId, s.payer, s.integrator, { name: s.platformMetaName }, purpose === "launch");
  if (purpose === "register") return [cuLimitTpl(), cuPriceTpl(cu), reg];
  const gc = s.globalConfig ?? ll.globalConfig(s.quoteMint);
  const pool = ll.pool(s.baseMint, s.quoteMint);
  const qtp: Slot = { bind: "quoteTokenProgram", oneOf: TOKEN_PROGS };
  const out: Tpl[] = [cuLimitTpl(), cuPriceTpl(cu), reg];
  out.push({
    label: "LaunchLab.initialize_v2",
    program: LAUNCHLAB_PROGRAM_ID,
    accounts: [
      K(s.payer, true, true), K(s.creator), K(gc), K(pdas.platformConfig), K(ll.authority()), K(pool, false, true),
      K(s.baseMint, true, true), K(s.quoteMint), K(ll.poolVault(pool, s.baseMint), false, true),
      K(ll.poolVault(pool, s.quoteMint), false, true), K(ll.metadata(s.baseMint), false, true), K(TOKEN_PROGRAM_ID), qtp,
      K(METADATA_PROGRAM_ID), K(SYSTEM_PROGRAM_ID), K(RENT_SYSVAR), K(ll.eventAuthority()), K(LAUNCHLAB_PROGRAM_ID),
    ],
    data: initV2Data(s, notes),
  });
  if (s.initialBuy) {
    const amountIn = BigInt(s.initialBuy.amountIn);
    const isSol = s.quoteMint === WSOL_MINT;
    const userBase = ata(s.payer, s.baseMint, TOKEN_PROGRAM_ID);
    out.push(ataIdemTpl("ATA.create_idempotent(buyer base)", s.payer, s.payer, s.baseMint, K(TOKEN_PROGRAM_ID)));
    const userQuoteSlot: Slot = { bind: "userQuote", w: true, derive: (b) => [ata(s.payer, s.quoteMint, b.quoteTokenProgram)] };
    if (isSol) {
      const wsolAta = ata(s.payer, WSOL_MINT, TOKEN_PROGRAM_ID);
      out.push(ataIdemTpl("ATA.create_idempotent(buyer WSOL)", s.payer, s.payer, WSOL_MINT, K(TOKEN_PROGRAM_ID)));
      out.push({
        label: "System.Transfer(payer -> own WSOL ATA, initialBuy)",
        program: SYSTEM_PROGRAM_ID,
        accounts: [K(s.payer, true, true), K(wsolAta, false, true)],
        data: exact(Buffer.concat([u32le(2), u64le(amountIn)])),
      });
      out.push({ label: "Token.SyncNative(own WSOL ATA)", program: TOKEN_PROGRAM_ID, accounts: [K(wsolAta, false, true)], data: exact(Buffer.from([17])) });
    }
    out.push({
      label: "LaunchLab.buy_exact_in",
      program: LAUNCHLAB_PROGRAM_ID,
      accounts: [
        K(s.payer, true, true), K(ll.authority()), K(gc), K(pdas.platformConfig), K(pool, false, true), K(userBase, false, true),
        userQuoteSlot, K(ll.poolVault(pool, s.baseMint), false, true), K(ll.poolVault(pool, s.quoteMint), false, true),
        K(s.baseMint), K(s.quoteMint), K(TOKEN_PROGRAM_ID), qtp, K(ll.eventAuthority()), K(LAUNCHLAB_PROGRAM_ID),
        K(SYSTEM_PROGRAM_ID), K(ll.platformFeeVault(pdas.platformConfig, s.quoteMint), false, true),
        K(ll.creatorFeeVault(s.creator, s.quoteMint), false, true),
      ],
      data: (d) => {
        const r = new Reader(d);
        if (r.hex(8) !== LL_DISC.buy_exact_in) return "not buy_exact_in";
        if (r.u64() !== amountIn) return "amountIn differs from input";
        const minOut = r.u64();
        if (minOut === 0n) return "minOut is 0";
        notes.push(`initial buy minOut ${minOut}`);
        if (r.u64() !== 0n) return "share fee rate must be 0";
        return r.end() ? null : "trailing data";
      },
    });
    if (isSol) {
      const wsolAta = ata(s.payer, WSOL_MINT, TOKEN_PROGRAM_ID);
      out.push({
        label: "Token.CloseAccount(own WSOL ATA -> payer)",
        program: TOKEN_PROGRAM_ID,
        accounts: [K(wsolAta, false, true), K(s.payer, true, true), K(s.payer, true, true)],
        data: exact(Buffer.from([9])),
      });
    }
  }
  return out;
}

export function registerTemplates(programId: string, payer: string, integrator: string, meta: { name?: string; web?: string; img?: string }): Tpl[] {
  return [registerTpl(programId, payer, integrator, meta)];
}

export interface ClaimSpec {
  programId: string;
  treasury: string;
  payer: string;
  integrator: string;
  computeUnitPrice?: string;
}

export function claimCurveTemplates(s: ClaimSpec & { quoteMint: string }): Tpl[] {
  const d = deriveIntegratorPdas(s.programId, s.integrator);
  const qtp: Slot = { bind: "quoteTokenProgram", oneOf: TOKEN_PROGS };
  const der = (owner: string) => (b: Binds) => (b.quoteTokenProgram ? [ata(owner, s.quoteMint, b.quoteTokenProgram)] : TOKEN_PROGS.map((p) => ata(owner, s.quoteMint, p)));
  const cu = s.computeUnitPrice !== undefined ? BigInt(s.computeUnitPrice) : undefined;
  const pre = [d.vault, s.integrator, s.treasury].map((o, i) =>
    ataIdemTpl(`ATA.create_idempotent(claim ${["vault", "integrator", "treasury"][i]})`, s.payer, o, s.quoteMint, qtp, true),
  );
  return [
    cuLimitTpl(),
    cuPriceTpl(cu),
    ...pre,
    {
      label: "plinth_split.claim_curve",
      program: s.programId,
      accounts: [
        K(s.payer, true, true), K(s.integrator), K(d.vault, false, true), K(d.platformConfig), K(ll.platformFeeVaultAuth()),
        K(ll.platformFeeVault(d.platformConfig, s.quoteMint), false, true), { bind: "vaultQuoteAta", w: true, derive: der(d.vault) },
        K(s.quoteMint), qtp, { bind: "integratorQuoteAta", w: true, derive: der(s.integrator) }, K(s.treasury),
        { bind: "plinthQuoteAta", w: true, derive: der(s.treasury) }, K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID), K(LAUNCHLAB_PROGRAM_ID),
      ],
      data: exact(Buffer.from([1])),
      tail: (b) => ({ pairs: [owedPair(s.programId, s.integrator, s.quoteMint, b.quoteTokenProgram), owedPair(s.programId, s.treasury, s.quoteMint, b.quoteTokenProgram)], memo: true }),
    },
    memoIxTpl(),
  ];
}

/** claim_lp: chain-dependent accounts are bound by position and cross-checked by derivation; the program re-checks them on-chain. */
export function claimLpTemplates(s: ClaimSpec): Tpl[] {
  const d = deriveIntegratorPdas(s.programId, s.integrator);
  const cu = s.computeUnitPrice !== undefined ? BigInt(s.computeUnitPrice) : undefined;
  // token program of mint i = the one for which vault_token_i == ATA(vault, mint_i, program)
  const progOf = (b: Binds, i: string) => TOKEN_PROGS.find((p) => ata(d.vault, b[`mint${i}`], p) === b[`vault${i}`]);
  const mintSlot = (i: string): Slot => ({
    bind: `mint${i}`,
    check: (a, b) => (TOKEN_PROGS.some((p) => ata(d.vault, a, p) === b[`vault${i}`]) ? null : `vault_token_${i} is not the vault's ATA of this mint`),
  });
  const recv = (name: string, owner: (b: Binds) => string, i: string): Slot => ({
    bind: name,
    w: true,
    derive: (b) => {
      const p = progOf(b, i);
      return p ? [ata(owner(b), b[`mint${i}`], p)] : [];
    },
  });
  if (d.vault === s.integrator) throw new PolicyError("integrator equals vault");
  return [
    cuLimitTpl(),
    cuPriceTpl(cu),
    {
      label: "plinth_split.claim_lp",
      program: s.programId,
      accounts: [
        K(s.payer, true, true), K(s.integrator), K(d.vault, false, true), { bind: "launchlabPool" }, { bind: "creator" },
        K(LOCK_AUTHORITY), { bind: "feeNftAccount", w: true }, { bind: "lockedLiquidity", w: true },
        K(CPMM_PROGRAM_ID), K(CPMM_AUTHORITY), { bind: "cpmmPool", w: true }, { bind: "lpMint", w: true },
        { bind: "vault0", w: true }, { bind: "vault1", w: true }, { bind: "token0Vault", w: true }, { bind: "token1Vault", w: true },
        mintSlot("0"), mintSlot("1"),
        { bind: "lockedLpVault", w: true, derive: (b) => [ata(LOCK_AUTHORITY, b.lpMint, TOKEN_PROGRAM_ID)] },
        K(TOKEN_PROGRAM_ID), K(TOKEN_2022_PROGRAM_ID), K(MEMO_PROGRAM_ID), K(LOCK_CPMM_PROGRAM_ID),
        recv("creator0", (b) => b.creator, "0"), recv("creator1", (b) => b.creator, "1"),
        recv("integrator0", () => s.integrator, "0"), recv("integrator1", () => s.integrator, "1"),
        K(s.treasury),
        recv("plinth0", () => s.treasury, "0"), recv("plinth1", () => s.treasury, "1"),
        K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID),
      ],
      data: exact(Buffer.from([2])),
      // (creator, integrator, PLINTH) x (mint0, mint1); claim_lp already carries Memo at accs[21]
      tail: (b) => {
        const p0 = progOf(b, "0"), p1 = progOf(b, "1");
        if (!p0 || !p1) throw new Error("token program of mint not determined");
        const pairs: [string, string][] = [];
        for (const w of [b.creator, s.integrator, s.treasury]) pairs.push(owedPair(s.programId, w, b.mint0, p0), owedPair(s.programId, w, b.mint1, p1));
        return { pairs };
      },
    },
    { label: "Memo(plinth)", program: MEMO_PROGRAM_ID, accounts: [], optional: true, data: exact(Buffer.from("plinth", "utf8")) },
  ];
}

// ---------------- v0.2: owed pairs, claim_withheld (3), withdraw_owed (4) ----------------

/** (owed_authority = PDA["owed", recipient, mint], owed_ata = ATA(owed_authority, mint, tokenProgram)) */
export function owedPair(programId: string, recipient: string, mint: string, tokenProgram: string): [string, string] {
  if (!tokenProgram) throw new Error("token program unknown for owed pair");
  const a = owedAuthority(programId, recipient, mint);
  return [a, ata(a, mint, tokenProgram)];
}

/** Optional standalone Memo("plinth") instruction (also puts the Memo program in the tx). */
function memoIxTpl(): Tpl {
  return { label: "Memo(plinth)", program: MEMO_PROGRAM_ID, accounts: [], optional: true, data: exact(Buffer.from("plinth", "utf8")) };
}

export interface WithheldSpec extends ClaimSpec {
  mint: string; // Token-2022 base mint with transfer fee
  quoteMint?: string; // if given, the LaunchLab pool must be ["pool", mint, quoteMint]
  creator?: string; // if given, must match
}

/** [CU limit?] [CU price?] [Token-2022 HarvestWithheldTokensToMint(mint, sources..)?] claim_withheld [Memo?]
 *  Harvest is permissionless: it only moves withheld fees from token accounts of this mint into the mint. */
export function claimWithheldTemplates(s: WithheldSpec): Tpl[] {
  const d = deriveIntegratorPdas(s.programId, s.integrator);
  const T22 = TOKEN_2022_PROGRAM_ID;
  const cu = s.computeUnitPrice !== undefined ? BigInt(s.computeUnitPrice) : undefined;
  const forbid = [s.payer, s.programId, d.vault, s.integrator, s.treasury, SYSTEM_PROGRAM_ID, T22, TOKEN_PROGRAM_ID, MEMO_PROGRAM_ID];
  return [
    cuLimitTpl(),
    cuPriceTpl(cu),
    {
      label: "Token2022.HarvestWithheldTokensToMint",
      program: T22,
      optional: true,
      accounts: [K(s.mint, false, true)],
      data: exact(Buffer.from([26, 4])),
      tail: () => ({ free: { min: 1, max: 20, forbid } }),
    },
    {
      label: "plinth_split.claim_withheld",
      program: s.programId,
      accounts: [
        K(s.payer, true, true), K(s.integrator), K(d.vault),
        s.quoteMint ? K(ll.pool(s.mint, s.quoteMint)) : { bind: "launchlabPool" },
        s.creator ? K(s.creator) : { bind: "creator" },
        K(s.mint, false, true), K(ata(d.vault, s.mint, T22), false, true), K(T22),
        { bind: "creatorAta", w: true, derive: (b) => [ata(s.creator ?? b.creator, s.mint, T22)] },
        K(ata(s.integrator, s.mint, T22), false, true), K(s.treasury), K(ata(s.treasury, s.mint, T22), false, true),
        K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID),
      ],
      data: exact(Buffer.from([3])),
      tail: (b) => ({
        pairs: [s.creator ?? b.creator, s.integrator, s.treasury].map((w) => owedPair(s.programId, w, s.mint, T22)),
        memo: true,
      }),
    },
    memoIxTpl(),
  ];
}

export interface WithdrawOwedSpec {
  programId: string;
  recipient: string; // = signer = fee payer = caller wallet
  mint: string;
  tokenProgram?: string;
  destination?: string; // default ATA(recipient, mint, tokenProgram); must be owned by recipient (program re-checks, 6016)
  computeUnitPrice?: string;
}

/** [CU price?] [ATA create_idempotent(recipient's own ATA)?] withdraw_owed [Memo?] */
export function withdrawOwedTemplates(s: WithdrawOwedSpec): Tpl[] {
  const cu = s.computeUnitPrice !== undefined ? BigInt(s.computeUnitPrice) : undefined;
  const oa = owedAuthority(s.programId, s.recipient, s.mint);
  const tpIdem: Slot = s.tokenProgram ? K(s.tokenProgram) : { bind: "tokenProgram", oneOf: TOKEN_PROGS };
  const tp: Slot = s.tokenProgram
    ? K(s.tokenProgram)
    : { bind: "tokenProgram", oneOf: TOKEN_PROGS, check: (a, b) => (ata(oa, s.mint, a) === b.owedAta ? null : "token program does not match the owed account") };
  const progs = (b: Binds) => (b.tokenProgram ? [b.tokenProgram] : s.tokenProgram ? [s.tokenProgram] : TOKEN_PROGS);
  return [
    cuPriceTpl(cu),
    ataIdemTpl("ATA.create_idempotent(recipient own)", s.recipient, s.recipient, s.mint, tpIdem, true),
    {
      label: "plinth_split.withdraw_owed",
      program: s.programId,
      accounts: [
        K(s.recipient, true, false), K(s.mint), K(oa),
        { bind: "owedAta", w: true, derive: (b) => progs(b).map((p) => ata(oa, s.mint, p)) },
        s.destination
          ? K(s.destination, false, true)
          : { bind: "destination", w: true, derive: (b) => progs(b).map((p) => ata(s.recipient, s.mint, p)) },
        tp,
      ],
      data: exact(Buffer.from([4])),
      tail: () => ({ memo: true }),
    },
    memoIxTpl(),
  ];
}

// ---------------- address lookup table tx (claim_lp ALT path, API v1.2) ----------------
export const ALT_PROGRAM_ID = "AddressLookupTab1e1111111111111111111111111";
export const MAX_ALT_ADDRESSES = 28; // API v1.2 table = 11 static + up to 12 owed = 23

/** txs[0] purpose "alt": AddressLookupTable create(authority = payer = caller) + extend(addresses).
 *  Returns templates; after a match, `binds.lookupTable` and `extended[table]` hold the new table's exact contents. */
export function altCreateTemplates(payer: string, extended: Record<string, string[]>, computeUnitPrice?: string): Tpl[] {
  const cu = computeUnitPrice !== undefined ? BigInt(computeUnitPrice) : undefined;
  return [
    cuPriceTpl(cu),
    {
      label: "AddressLookupTable.create(authority = payer)",
      program: ALT_PROGRAM_ID,
      accounts: [{ bind: "lookupTable", w: true }, K(payer, true, false), K(payer, true, true), K(SYSTEM_PROGRAM_ID)],
      data: (d, b) => {
        const r = new Reader(d);
        if (r.u32() !== 0) return "not CreateLookupTable";
        const slot = r.u64();
        const bump = r.u8();
        if (!r.end()) return "trailing data";
        const slotLe = Buffer.alloc(8);
        slotLe.writeBigUInt64LE(slot);
        const [addr, b2] = PublicKey.findProgramAddressSync([new PublicKey(payer).toBuffer(), slotLe], new PublicKey(ALT_PROGRAM_ID));
        if (addr.toBase58() !== b.lookupTable || b2 !== bump) return "lookup table address is not PDA(payer, recentSlot)";
        return null;
      },
    },
    {
      label: "AddressLookupTable.extend",
      program: ALT_PROGRAM_ID,
      accounts: [{ bind: "lookupTable", w: true }, K(payer, true, false), K(payer, true, true), K(SYSTEM_PROGRAM_ID)],
      data: (d, b) => {
        const r = new Reader(d);
        if (r.u32() !== 2) return "not ExtendLookupTable";
        const n = Number(r.u64());
        if (n < 1 || n > MAX_ALT_ADDRESSES) return `extend count ${n} not in 1..${MAX_ALT_ADDRESSES}`;
        const list: string[] = [];
        for (let i = 0; i < n; i++) list.push(new PublicKey(Buffer.from(r.hex(32), "hex")).toBase58());
        if (!r.end()) return "trailing data";
        if (new Set(list).size !== list.length) return "duplicate addresses in extend";
        extended[b.lookupTable] = list;
        return null;
      },
    },
  ];
}
