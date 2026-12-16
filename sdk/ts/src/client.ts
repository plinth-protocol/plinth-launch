import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { DEFAULT_BASE_URL, PLINTH_SPLIT_PROGRAM_ID, PLINTH_TREASURY, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT } from "./constants.js";
import { assertAddress, deriveIntegratorPdas, IntegratorPdas } from "./pda.js";
import { decodeTx, verifyTx, VerifyReport, TxVerificationError } from "./verify.js";
import { Signer, SendConnection, signTx, sendSigned, withFreshBlockhash } from "./sign.js";
import { altCreateTemplates, launchTemplates, registerTemplates, claimCurveTemplates, claimLpTemplates, claimWithheldTemplates, withdrawOwedTemplates, matchTemplates, type MatchReport, type LaunchSpec } from "./policy.js";

// ---- API contract: build/api/API_SPEC.md v1.0 (2026-12-16) ----

const INT = /^\d+$/;

export interface LaunchParams {
  /** Token creator (LaunchLab creator, receives the creator half of graduated LP fees). */
  creator: string;
  /** Fee payer and signer; defaults to creator. */
  payer?: string;
  /** Integrator receiving 75 % of platform fees. Omit = direct launch (PLINTH_TREASURY, 100 % PLINTH). */
  integrator?: string;
  name: string; // <= 32 bytes
  symbol: string; // <= 10 bytes
  uri: string; // <= 200 bytes, http(s)/ipfs/ar
  quoteMint?: string; // default SOL
  globalConfig?: string;
  curve?: { supply?: string; totalSellA?: string; totalFundRaisingB?: string; migrateType?: "cpmm" | "amm" };
  vesting?: { totalLockedAmount?: string; cliffPeriod?: string; unlockPeriod?: string };
  creatorFeeOn?: "quote" | "both";
  /** Initial buy in quote atomic units. */
  initialBuy?: { amountIn: string; slippageBps?: number };
  platformMeta?: { name?: string; web?: string; img?: string };
  computeUnitPrice?: string;
}

export interface RegisterParams {
  payer: string;
  integrator: string;
  name?: string;
  web?: string;
  img?: string;
}

export type ClaimParams =
  | { payer: string; integrator: string; kind: "curve"; quoteMint: string }
  | { payer: string; integrator: string; kind: "lp"; pool: string; lookupTable?: string }
  /** v0.2: Token-2022 transfer-fee withheld amounts of a base mint launched under this integrator. */
  | { payer: string; integrator: string; kind: "withheld"; mint: string; quoteMint?: string; creator?: string; pool?: string; sources?: string[] };

/** v0.2 withdraw_owed: the recipient (= signer = fee payer) withdraws its own owed balance of `mint`. */
export interface WithdrawOwedParams {
  recipient: string;
  mint: string;
  /** default: recipient's ATA; any token account owned by the recipient (the program re-checks) */
  destination?: string;
  tokenProgram?: string;
  computeUnitPrice?: string;
}

export interface UnsignedTxResponse {
  /** base64 unsigned VersionedTransaction (v0) */
  tx: string;
  signers?: string[];
  feePayer?: string;
  recentBlockhash?: string;
  lastValidBlockHeight?: number;
  accounts?: Record<string, string>;
  cost?: { lamports?: Record<string, unknown>; sol?: string };
  summary?: string;
  warnings?: string[];
  alreadyRegistered?: boolean;
  [k: string]: unknown;
}

export interface QuoteInfo {
  globalConfig: string;
  quoteMint: string;
  tokenProgram: string | null;
  decimals: number | null;
  [k: string]: unknown;
}

export interface IntegratorStatus {
  integrator: string;
  pdas: { admin: string; vault: string; state: string; platformConfig: string };
  registered: boolean;
  configCheck?: { ok: boolean; reasons: string[]; [k: string]: unknown };
  vaultLamports?: string;
  unclaimedCurve?: Array<{ quoteMint: string; platformFeeVault: string; amount: string; tokenProgram: string }>;
  feeNfts?: Array<{ nftMint: string; lockedLiquidity: string; pool: string; vaultNftAccount: string }>;
  [k: string]: unknown;
}

export interface PlinthClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  /** plinth_split program ID; enables local PDA verification. */
  programId?: string | null;
  /** PLINTH treasury; the integrator used for direct launches in PDA verification. */
  treasury?: string | null;
  timeoutMs?: number;
}

export class PlinthApiError extends Error {
  constructor(
    public status: number,
    public body: unknown,
    msg: string,
  ) {
    super(msg);
    this.name = "PlinthApiError";
  }
}

export interface PreparedTx {
  response: UnsignedTxResponse;
  /** The main transaction (the launch / register / claim). */
  tx: VersionedTransaction;
  report: VerifyReport;
  /** Every transaction to sign and send, in order (launch may be split: register, then launch). */
  txs: VersionedTransaction[];
  /** Instruction-level match result per tx (labels of allowed instructions found). */
  policy: MatchReport[];
  /** Mint keypair generated locally for launch; never sent anywhere. */
  mintKeypair?: Keypair;
  /** Values the SDK could not pin from inputs (reported, not trusted). */
  notes: string[];
  /**
   * v1.0.1: re-runs the same fee-payer/program checks and the same instruction templates on a
   * replacement of txs[i] (e.g. after withFreshBlockhash). Throws exactly like prepare* would.
   */
  recheck: (i: number, tx: VersionedTransaction) => MatchReport;
  /** v1.0.1: accounts that must be visible at 'confirmed' before txs[i] is sent (e.g. the platform config created by the register tx). */
  waitBefore: string[][];
}

export interface PrepareOptions {
  /** Contents of address lookup tables used by the tx (claim_lp). Missing contents = refused. */
  lookupTables?: Record<string, string[]>;
  /** If given, lookup tables not in `lookupTables` are fetched from this RPC connection (addresses only; entries are append-only). */
  connection?: { getAddressLookupTable(key: PublicKey): Promise<{ value: { state: { addresses: PublicKey[] } } | null }> };
}

async function lookupTablesFor(tx: VersionedTransaction, opts: PrepareOptions, known: Record<string, string[]> = {}): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = { ...(opts.lookupTables ?? {}), ...known };
  for (const l of tx.message.addressTableLookups ?? []) {
    const k = l.accountKey.toBase58();
    if (out[k] || !opts.connection) continue;
    const r = await opts.connection.getAddressLookupTable(l.accountKey);
    if (!r.value) throw new TxVerificationError(`lookup table ${k} not found`);
    out[k] = r.value.state.addresses.map((a) => a.toBase58());
  }
  return out;
}

/** Cross-check the API's declared signers/payer against the decoded message. */
function checkDeclared(resp: UnsignedTxResponse, report: VerifyReport): void {
  if (resp.feePayer !== undefined && resp.feePayer !== report.feePayer) {
    throw new TxVerificationError(`API feePayer ${resp.feePayer} differs from message fee payer ${report.feePayer}`);
  }
  if (resp.signers !== undefined && JSON.stringify(resp.signers) !== JSON.stringify(report.requiredSigners)) {
    throw new TxVerificationError("API signers list differs from the message's required signers");
  }
}

function singleRecheck(policy: MatchReport[], run: (tx: VersionedTransaction) => MatchReport): (i: number, tx: VersionedTransaction) => MatchReport {
  return (i, tx) => {
    if (i !== 0) throw new TxVerificationError(`recheck: no tx #${i}`);
    const pol = run(tx);
    if (JSON.stringify(pol.matched) !== JSON.stringify(policy[0].matched)) throw new TxVerificationError("recheck: instruction list changed");
    return pol;
  };
}

export class PlinthClient {
  readonly baseUrl: string;
  readonly programId: string | null;
  readonly treasury: string | null;
  private readonly f: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: PlinthClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.f = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.programId = "programId" in opts ? (opts.programId ?? null) : PLINTH_SPLIT_PROGRAM_ID;
    this.treasury = "treasury" in opts ? (opts.treasury ?? null) : PLINTH_TREASURY;
    this.timeoutMs = opts.timeoutMs ?? 20000;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await this.f(this.baseUrl + path, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        /* keep raw text */
      }
      if (!res.ok) {
        const p = parsed as { error?: string; field?: string } | null;
        const m = p?.error ? `${p.error}${p.field ? ` (${p.field})` : ""}` : text;
        throw new PlinthApiError(res.status, parsed, `PLINTH API ${method} ${path} -> ${res.status}: ${m}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private static normalizeTx(r: UnsignedTxResponse & { transaction?: string }): UnsignedTxResponse {
    const tx = r.tx ?? r.transaction;
    if (typeof tx !== "string" || tx.length === 0) throw new Error("API response has no tx");
    return { ...r, tx };
  }

  // ---- raw API calls (return unsigned tx, no local signing) ----

  async health(): Promise<Record<string, unknown>> {
    return this.call("GET", "/v1/health");
  }

  async buildLaunch(p: LaunchParams & { baseMint: string }): Promise<UnsignedTxResponse> {
    assertAddress(p.creator, "creator");
    if (p.payer !== undefined) assertAddress(p.payer, "payer");
    assertAddress(p.baseMint, "baseMint");
    if (p.quoteMint !== undefined) assertAddress(p.quoteMint, "quoteMint");
    if (p.globalConfig !== undefined) assertAddress(p.globalConfig, "globalConfig");
    if (p.integrator !== undefined) assertAddress(p.integrator, "integrator");
    if (!p.name || !p.symbol || !p.uri) throw new Error("name, symbol and uri are required");
    if (Buffer.byteLength(p.name) > 32) throw new Error("name exceeds 32 bytes");
    if (Buffer.byteLength(p.symbol) > 10) throw new Error("symbol exceeds 10 bytes");
    if (Buffer.byteLength(p.uri) > 200) throw new Error("uri exceeds 200 bytes");
    if (p.initialBuy !== undefined && !INT.test(p.initialBuy.amountIn)) {
      throw new Error("initialBuy.amountIn must be a non-negative integer string (quote atomic units)");
    }
    return PlinthClient.normalizeTx(await this.call("POST", "/v1/launch", p));
  }

  async buildRegister(p: RegisterParams): Promise<UnsignedTxResponse> {
    assertAddress(p.payer, "payer");
    assertAddress(p.integrator, "integrator");
    return PlinthClient.normalizeTx(await this.call("POST", "/v1/register", p));
  }

  async buildClaim(p: ClaimParams): Promise<UnsignedTxResponse> {
    assertAddress(p.payer, "payer");
    assertAddress(p.integrator, "integrator");
    if (p.kind === "curve") assertAddress(p.quoteMint, "quoteMint");
    else if (p.kind === "lp") assertAddress(p.pool, "pool");
    else if (p.kind === "withheld") {
      assertAddress(p.mint, "mint");
      if (p.quoteMint !== undefined) assertAddress(p.quoteMint, "quoteMint");
      if (p.creator !== undefined) assertAddress(p.creator, "creator");
    } else throw new Error("kind must be curve, lp or withheld");
    return PlinthClient.normalizeTx(await this.call("POST", "/v1/claim", p));
  }

  /** All launchable quotes (API reads Raydium GlobalConfigs). `search` filters locally by mint/globalConfig. */
  async quotes(search?: string, refresh = false): Promise<QuoteInfo[]> {
    const r = await this.call<{ quotes?: QuoteInfo[] } | QuoteInfo[]>("GET", `/v1/quotes${refresh ? "?refresh=1" : ""}`);
    const all = Array.isArray(r) ? r : (r?.quotes ?? []);
    if (!search) return all;
    const s = search.toLowerCase();
    return all.filter(
      (q) =>
        q.quoteMint?.toLowerCase().includes(s) ||
        q.globalConfig?.toLowerCase().includes(s) ||
        (typeof q.symbol === "string" && q.symbol.toLowerCase().includes(s)),
    );
  }

  /** Integrator status. When programId is known, the API's PDAs must match local derivation. */
  async integrator(addr: string): Promise<IntegratorStatus> {
    assertAddress(addr, "integrator");
    const st = await this.call<IntegratorStatus>("GET", `/v1/integrator/${addr}`);
    if (this.programId && st?.pdas) {
      const local = deriveIntegratorPdas(this.programId, addr);
      for (const k of ["admin", "vault", "state", "platformConfig"] as const) {
        if (st.pdas[k] !== local[k]) {
          throw new TxVerificationError(`API ${k} ${st.pdas[k]} differs from locally derived ${local[k]}`);
        }
      }
    }
    return st;
  }

  /** Deterministic PDAs (needs programId). */
  pdas(integrator: string): IntegratorPdas {
    if (!this.programId) throw new Error("programId not configured");
    return deriveIntegratorPdas(this.programId, integrator);
  }

  // ---- prepare = build + decode + exact instruction-level verification (audit H1) ----

  private deployment(): { programId: string; treasury: string } {
    if (!this.programId || !this.treasury) {
      throw new TxVerificationError("plinth_split program ID or PLINTH treasury not set; refusing to build or sign");
    }
    return { programId: this.programId, treasury: this.treasury };
  }

  private static txList(resp: UnsignedTxResponse): { tx: string; purpose: string }[] {
    const raw = (resp as { txs?: { tx: string; purpose?: string }[] }).txs;
    if (Array.isArray(raw) && raw.length > 0) {
      if (raw.length > 2) throw new TxVerificationError("too many transactions in response");
      const list = raw.map((x) => ({ tx: x.tx, purpose: x.purpose ?? "launch" }));
      if (list[list.length - 1].tx !== resp.tx) throw new TxVerificationError("response tx is not the last of txs");
      return list;
    }
    return [{ tx: resp.tx, purpose: "launch" }];
  }

  async prepareLaunch(p: LaunchParams, opts: { mintKeypair?: Keypair } = {}): Promise<PreparedTx> {
    const dep = this.deployment();
    const mintKeypair = opts.mintKeypair ?? Keypair.generate();
    const baseMint = mintKeypair.publicKey.toBase58();
    const response = await this.buildLaunch({ ...p, baseMint });
    const payer = p.payer ?? p.creator;
    const spec: LaunchSpec = {
      programId: dep.programId,
      payer,
      creator: p.creator,
      integrator: p.integrator ?? dep.treasury,
      baseMint,
      quoteMint: p.quoteMint ?? WSOL_MINT,
      globalConfig: p.globalConfig,
      name: p.name,
      symbol: p.symbol,
      uri: p.uri,
      curve: p.curve,
      vesting: p.vesting,
      creatorFeeOn: p.creatorFeeOn,
      initialBuy: p.initialBuy,
      platformMetaName: p.platformMeta?.name,
      computeUnitPrice: p.computeUnitPrice,
    };
    const list = PlinthClient.txList(response);
    if (list.length === 2 && list[0].purpose !== "register") throw new TxVerificationError("first of two txs must be the register tx");
    const notes: string[] = [];
    const txs: VersionedTransaction[] = [];
    const policy: MatchReport[] = [];
    let report!: VerifyReport;
    const purposeOf = (i: number) => (list.length === 2 && i === 0 ? "register" : "launch");
    const check = (i: number, tx: VersionedTransaction, n: string[]): [VerifyReport, MatchReport] => {
      const purpose = purposeOf(i);
      const rep = verifyTx(tx, { feePayer: payer, allowedExtraSigners: purpose === "launch" ? [baseMint] : [], programId: dep.programId });
      return [rep, matchTemplates(tx, launchTemplates(spec, purpose, n))];
    };
    for (const [i, item] of list.entries()) {
      const tx = decodeTx(item.tx);
      const [rep, pol] = check(i, tx, notes);
      policy.push(pol);
      txs.push(tx);
      report = rep;
    }
    if (!report.requiredSigners.includes(baseMint)) throw new TxVerificationError("launch tx does not require the new mint signature");
    report.pdaChecked = true;
    checkDeclared(response, report);
    const recheck = (i: number, tx: VersionedTransaction): MatchReport => {
      if (!(i >= 0 && i < txs.length)) throw new TxVerificationError(`recheck: no tx #${i}`);
      const [rep, pol] = check(i, tx, []);
      if (purposeOf(i) === "launch" && !rep.requiredSigners.includes(baseMint)) throw new TxVerificationError("launch tx does not require the new mint signature");
      if (JSON.stringify(pol.matched) !== JSON.stringify(policy[i].matched)) throw new TxVerificationError(`recheck: tx #${i} instruction list changed`);
      return pol;
    };
    // the launch tx of a split pair needs the integrator's LaunchLab platform config that the register tx creates
    const waitBefore = txs.map((_, i) => (i === 1 && list.length === 2 ? [deriveIntegratorPdas(dep.programId, spec.integrator).platformConfig] : []));
    return { response, tx: txs[txs.length - 1], txs, report, policy, mintKeypair, notes, recheck, waitBefore };
  }

  async prepareRegister(p: RegisterParams): Promise<PreparedTx> {
    const dep = this.deployment();
    const response = await this.buildRegister(p);
    const tx = decodeTx(response.tx);
    const report = verifyTx(tx, { feePayer: p.payer, programId: dep.programId });
    const tpl = () => registerTemplates(dep.programId, p.payer, p.integrator, { name: p.name, web: p.web, img: p.img });
    const policy = [matchTemplates(tx, tpl())];
    report.pdaChecked = true;
    checkDeclared(response, report);
    const recheck = singleRecheck(policy, (t) => (verifyTx(t, { feePayer: p.payer, programId: dep.programId }), matchTemplates(t, tpl())));
    return { response, tx, txs: [tx], report, policy, notes: [], recheck, waitBefore: [[]] };
  }

  async prepareClaim(p: ClaimParams & { computeUnitPrice?: string }, opts: PrepareOptions = {}): Promise<PreparedTx> {
    const dep = this.deployment();
    const response = await this.buildClaim(p);
    const raw = (response as { txs?: { tx: string; purpose?: string }[] }).txs;
    const items = Array.isArray(raw) && raw.length ? raw : [{ tx: response.tx, purpose: "claim" }];
    if (items.length > 2 || items[items.length - 1].tx !== response.tx) throw new TxVerificationError("unexpected txs list in claim response");
    const policy: MatchReport[] = [];
    const txs: VersionedTransaction[] = [];
    // tables created in this response: contents = exactly what the verified extend instruction writes
    const created: Record<string, string[]> = {};
    if (items.length === 2) {
      if (p.kind !== "lp" || items[0].purpose !== "alt") throw new TxVerificationError("only claim_lp may be preceded by an address-lookup-table tx");
      const altTx = decodeTx(items[0].tx);
      verifyTx(altTx, { feePayer: p.payer, programId: dep.programId });
      policy.push(matchTemplates(altTx, altCreateTemplates(p.payer, created, p.computeUnitPrice)));
      txs.push(altTx);
    }
    const tx = decodeTx(response.tx);
    const report = verifyTx(tx, { feePayer: p.payer, programId: dep.programId });
    const tables = await lookupTablesFor(tx, opts, created);
    // the API's declared table contents are only cross-checked, never trusted
    const declared = (response as { lookupTables?: Record<string, string[]> }).lookupTables ?? {};
    for (const [k, v] of Object.entries(declared)) {
      if (tables[k] && JSON.stringify(tables[k]) !== JSON.stringify(v)) throw new TxVerificationError(`API lookupTables[${k}] differs from the verified/fetched contents`);
    }
    const base = { programId: dep.programId, treasury: dep.treasury, payer: p.payer, integrator: p.integrator, computeUnitPrice: p.computeUnitPrice };
    const tpls =
      p.kind === "curve"
        ? claimCurveTemplates({ ...base, quoteMint: p.quoteMint })
        : p.kind === "lp"
          ? claimLpTemplates(base)
          : claimWithheldTemplates({ ...base, mint: p.mint, quoteMint: p.quoteMint, creator: p.creator });
    policy.push(matchTemplates(tx, tpls, tables));
    txs.push(tx);
    report.pdaChecked = true;
    checkDeclared(response, report);
    const last = txs.length - 1;
    const recheck = (i: number, t: VersionedTransaction): MatchReport => {
      if (!(i >= 0 && i <= last)) throw new TxVerificationError(`recheck: no tx #${i}`);
      verifyTx(t, { feePayer: p.payer, programId: dep.programId });
      const pol = i === last ? matchTemplates(t, tpls, tables) : matchTemplates(t, altCreateTemplates(p.payer, {}, p.computeUnitPrice));
      if (JSON.stringify(pol.matched) !== JSON.stringify(policy[i].matched)) throw new TxVerificationError(`recheck: tx #${i} instruction list changed`);
      return pol;
    };
    // claim_lp after its ALT tx: every lookup table the claim tx reads must be visible first
    const waitBefore = txs.map((t, i) => (i === last && txs.length === 2 ? t.message.addressTableLookups.map((l) => l.accountKey.toBase58()) : []));
    return { response, tx, txs, report, policy, notes: [], recheck, waitBefore };
  }

  async buildWithdrawOwed(p: WithdrawOwedParams): Promise<UnsignedTxResponse> {
    assertAddress(p.recipient, "recipient");
    assertAddress(p.mint, "mint");
    if (p.destination !== undefined) assertAddress(p.destination, "destination");
    return PlinthClient.normalizeTx(await this.call("POST", "/v1/withdraw-owed", p));
  }

  /** v0.2: build + exact verification of withdraw_owed (recipient signs; destination owned by recipient). */
  async prepareWithdrawOwed(p: WithdrawOwedParams): Promise<PreparedTx> {
    const dep = this.deployment();
    if (p.tokenProgram !== undefined && p.tokenProgram !== TOKEN_PROGRAM_ID && p.tokenProgram !== TOKEN_2022_PROGRAM_ID) throw new Error("tokenProgram must be Token or Token-2022");
    const response = await this.buildWithdrawOwed(p);
    const tx = decodeTx(response.tx);
    const report = verifyTx(tx, { feePayer: p.recipient, programId: dep.programId });
    const tpl = () => withdrawOwedTemplates({ programId: dep.programId, ...p });
    const policy = [matchTemplates(tx, tpl())];
    report.pdaChecked = true;
    checkDeclared(response, report);
    const recheck = singleRecheck(policy, (t) => (verifyTx(t, { feePayer: p.recipient, programId: dep.programId }), matchTemplates(t, tpl())));
    return { response, tx, txs: [tx], report, policy, notes: [], recheck, waitBefore: [[]] };
  }

  // ---- one-call helpers: prepare, sign with caller's signer, send ----

  /** Launch with the signer as creator and payer. Returns the (last) tx signature. */
  async launch(
    p: Omit<LaunchParams, "creator" | "payer">,
    signer: Signer,
    connection: SequenceConnection,
    opts: SequenceOptions = {},
  ): Promise<{ signature: string; mint: string; signatures: string[] }> {
    const wallet = signer.publicKey.toBase58();
    const prep = await this.prepareLaunch({ ...p, creator: wallet });
    const sigs = await sendSequence(prep, signer, connection, ["register", "launch"], opts);
    return { signature: sigs[sigs.length - 1], mint: prep.mintKeypair!.publicKey.toBase58(), signatures: sigs };
  }

  async register(integrator: string, signer: Signer, connection: SendConnection): Promise<string> {
    const prep = await this.prepareRegister({ payer: signer.publicKey.toBase58(), integrator });
    return sendSigned(await signTx(prep.tx, signer), connection);
  }

  async claim(
    p: DistributiveOmit<ClaimParams, "payer">,
    signer: Signer,
    connection: SendConnection,
    opts: PrepareOptions = {},
  ): Promise<string> {
    const prep = await this.prepareClaim({ ...p, payer: signer.publicKey.toBase58() } as ClaimParams, opts);
    const sigs = await sendSequence(prep, signer, connection as SequenceConnection, ["lookup table", "claim"]);
    return sigs[sigs.length - 1];
  }

  /** v0.2: claim Token-2022 withheld transfer fees of `mint` (Harvest + claim_withheld), split creator / integrator / PLINTH. */
  async claimWithheld(
    p: { integrator: string; mint: string; quoteMint?: string; creator?: string },
    signer: Signer,
    connection: SendConnection,
    opts: PrepareOptions = {},
  ): Promise<string> {
    return this.claim({ ...p, kind: "withheld" }, signer, connection, opts);
  }

  /** v0.2: the signer withdraws its own owed balance of `mint` to a token account it owns. */
  async withdrawOwed(p: Omit<WithdrawOwedParams, "recipient">, signer: Signer, connection: SendConnection): Promise<string> {
    const prep = await this.prepareWithdrawOwed({ ...p, recipient: signer.publicKey.toBase58() });
    return sendSigned(await signTx(prep.tx, signer), connection);
  }
}

/** v1.0.1: what a multi-tx sequence needs from the caller's RPC connection (web3.js Connection fits). */
export type SequenceConnection = SendConnection & {
  confirmTransaction?: (sig: string | { signature: string; blockhash: string; lastValidBlockHeight: number }, commitment?: string) => Promise<unknown>;
  getLatestBlockhash?: (commitment?: string) => Promise<{ blockhash: string; lastValidBlockHeight: number }>;
  getAccountInfo?: (key: PublicKey, commitment?: string) => Promise<unknown | null>;
};

export interface SequenceOptions {
  /** max wait for accounts created by an earlier tx to be visible at 'confirmed' (default 20000 ms) */
  visibleTimeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Send prepared txs in order. Every tx after the first is re-stamped with a blockhash fetched
 * right before it is signed (withFreshBlockhash: only the 32 blockhash bytes change), re-checked
 * against the same instruction templates (prep.recheck), signed (wallet first, then the local mint
 * key for the launch tx), sent, and confirmed against its OWN blockhash/lastValidBlockHeight.
 * Before a tx is sent, accounts in prep.waitBefore[i] must be visible at 'confirmed'.
 */
export async function sendSequence(prep: PreparedTx, signer: Signer, connection: SequenceConnection, labels: [string, string], opts: SequenceOptions = {}): Promise<string[]> {
  const txs = prep.txs;
  const n = txs.length;
  const sleep = opts.sleep ?? sleepMs;
  if (n > 1) {
    if (!connection.confirmTransaction) throw new Error(`a ${n}-tx sequence needs a connection with confirmTransaction`);
    if (!connection.getLatestBlockhash) throw new Error(`a ${n}-tx sequence needs a connection with getLatestBlockhash (fresh blockhash per tx)`);
  }
  const sigs: string[] = [];
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    let tx = txs[i];
    let bh: { blockhash: string; lastValidBlockHeight: number } | null = null;
    if (i > 0) {
      for (const k of prep.waitBefore?.[i] ?? []) await waitVisible(connection, k, opts.visibleTimeoutMs ?? 20000, opts.pollMs ?? 1000, sleep);
      bh = await connection.getLatestBlockhash!("confirmed");
      tx = withFreshBlockhash(tx, bh.blockhash);
      prep.recheck(i, tx); // same allowlist, instruction by instruction
    }
    const signed = await signTx(tx, signer, last && prep.mintKeypair ? [prep.mintKeypair] : []);
    const sig = await sendSigned(signed, connection);
    sigs.push(sig);
    if (!last) {
      const ownBh = signed.message.recentBlockhash;
      const lv = bh && bh.blockhash === ownBh ? bh.lastValidBlockHeight : (prep.response.recentBlockhash === ownBh ? prep.response.lastValidBlockHeight : undefined);
      const arg = typeof lv === "number" ? { signature: sig, blockhash: ownBh, lastValidBlockHeight: lv } : sig;
      const r = (await connection.confirmTransaction!(arg, "confirmed")) as { value?: { err?: unknown } } | undefined;
      if (r?.value?.err) throw new Error(`tx ${i + 1}/${n} (${labels[0]}) failed on-chain: ${JSON.stringify(r.value.err)} (signature ${sig}); stopped, the next tx was not sent`);
    }
  }
  return sigs;
}

async function waitVisible(connection: SequenceConnection, key: string, timeoutMs: number, pollMs: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (!connection.getAccountInfo) return; // caller's connection cannot read accounts; the next tx's preflight is the check
  const pk = new PublicKey(key);
  for (let waited = 0; ; waited += pollMs) {
    if (await connection.getAccountInfo(pk, "confirmed")) return;
    if (waited >= timeoutMs) throw new Error(`account ${key} created by the previous tx is not visible at 'confirmed' after ${timeoutMs} ms; stopped before sending the next tx (the previous tx is confirmed; retrying later is safe)`);
    await sleep(pollMs);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
