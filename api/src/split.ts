// plinth_split instruction encoding. Account order follows the program IDL and is checked against it at load time.
// v0.2: instructions 1, 2 and 3 get owed pairs (owed_authority read-only, owed_ata writable) in their remaining accounts, and (1, 3) the Memo account.
import { PublicKey, TransactionInstruction, type AccountMeta } from "@solana/web3.js";
import { owedAuthority } from "./owed.ts";
import { W } from "./borsh.ts";
import {
  splitProgramId, plinthTreasury, cpswapConfig, splitDisc, splitIdl, SYSTEM_PROGRAM, LAUNCHLAB, ATA_PROGRAM,
  TOKEN_PROGRAM, TOKEN_2022_PROGRAM, MEMO_PROGRAM, LOCK_PROGRAM, LOCK_AUTHORITY, CPMM_PROGRAM, CPMM_AUTHORITY,
} from "./consts.ts";
import { ll, ata } from "./launchlab.ts";

const enc = (s: string) => Buffer.from(s, "utf8");
const m = (pubkey: PublicKey, isSigner = false, isWritable = false): AccountMeta => ({ pubkey, isSigner, isWritable });

export function splitPdas(integrator: PublicKey) {
  const pid = splitProgramId();
  const admin = PublicKey.findProgramAddressSync([enc("admin"), integrator.toBuffer()], pid)[0];
  const vault = PublicKey.findProgramAddressSync([enc("vault"), integrator.toBuffer()], pid)[0];
  const state = PublicKey.findProgramAddressSync([enc("state"), integrator.toBuffer()], pid)[0];
  const platformConfig = ll.platformConfig(admin);
  return { programId: pid, admin, vault, state, platformConfig };
}

function checkOrder(name: string, keys: AccountMeta[], labels: string[]) {
  const idl = splitAccountNamesRequired(name);
  if (idl && (idl.length !== labels.length || idl.some((n, i) => n !== labels[i])))
    throw new Error(`plinth_split ${name} account order differs from the IDL: IDL=${idl.join(",")} code=${labels.join(",")}`);
  if (keys.length !== labels.length) throw new Error("internal error: account count");
}

/** register. With integratorSigns=true the name/web/img arguments are included and the integrator is marked as a signer. */
export function registerIx(p: { payer: PublicKey; integrator: PublicKey; integratorSigns: boolean; name?: string; web?: string; img?: string }) {
  const d = splitPdas(p.integrator);
  const labels = ["payer", "integrator", "admin", "vault", "state", "platform_config", "cpswap_config", "system_program", "launchlab_program"];
  const signs = p.integratorSigns || p.integrator.equals(p.payer);
  const keys = [
    m(p.payer, true, true), m(p.integrator, signs, false),
    m(d.admin, false, true), m(d.vault), m(d.state, false, true), m(d.platformConfig, false, true), m(cpswapConfig()),
    m(SYSTEM_PROGRAM), m(LAUNCHLAB),
  ];
  checkOrder("register", keys, labels);
  const w = new W().u8(splitDisc("register"));
  if (signs) w.str(p.name ?? "PLINTH").str(p.web ?? "").str(p.img ?? "");
  return { ix: new TransactionInstruction({ programId: d.programId, keys, data: w.done() }), pdas: d, integratorSigns: signs };
}

/** Required account names from the IDL (optional ones excluded). */
function splitAccountNamesRequired(name: string): string[] | null {
  const ix = splitIdl().idl.instructions.find((x) => x.name === name);
  return ix ? ix.accounts.filter((a) => !a.optional).sort((a, b) => a.i - b.i).map((a) => a.name) : null;
}
const memoMeta = (): AccountMeta => m(MEMO_PROGRAM);

export function claimCurveIx(p: { caller: PublicKey; integrator: PublicKey; quoteMint: PublicKey; quoteTokenProgram: PublicKey; tail?: AccountMeta[] }) {
  const d = splitPdas(p.integrator);
  const T = plinthTreasury();
  const labels = ["caller", "integrator", "vault", "platform_config", "fee_vault_authority", "platform_fee_vault", "vault_quote_ata",
    "quote_mint", "token_program", "integrator_quote_ata", "plinth_treasury", "plinth_quote_ata", "system_program",
    "associated_token_program", "launchlab_program"];
  const platformFeeVault = ll.platformFeeVault(d.platformConfig, p.quoteMint);
  const accts = {
    vaultQuoteAta: ata(d.vault, p.quoteMint, p.quoteTokenProgram),
    integratorQuoteAta: ata(p.integrator, p.quoteMint, p.quoteTokenProgram),
    plinthQuoteAta: ata(T, p.quoteMint, p.quoteTokenProgram),
  };
  const keys = [
    m(p.caller, true, true), m(p.integrator), m(d.vault, false, true), m(d.platformConfig), m(ll.platformFeeVaultAuth()),
    m(platformFeeVault, false, true), m(accts.vaultQuoteAta, false, true), m(p.quoteMint), m(p.quoteTokenProgram),
    m(accts.integratorQuoteAta, false, true), m(T), m(accts.plinthQuoteAta, false, true), m(SYSTEM_PROGRAM),
    m(ATA_PROGRAM), m(LAUNCHLAB),
  ];
  checkOrder("claim_curve", keys, labels);
  return {
    ix: new TransactionInstruction({ programId: d.programId, keys: [...keys, ...(p.tail ?? [])], data: Buffer.from([splitDisc("claim_curve")]) }),
    pdas: { ...d, platformFeeVault, ...accts, plinthTreasury: T },
  };
}

export type LpCtx = {
  caller: PublicKey; integrator: PublicKey; launchlabPool: PublicKey; creator: PublicKey; feeNftMint: PublicKey;
  cpmmPool: PublicKey; lpMint: PublicKey; mint0: PublicKey; mint1: PublicKey; prog0: PublicKey; prog1: PublicKey;
  token0Vault: PublicKey; token1Vault: PublicKey; tail?: AccountMeta[];
};
export function claimLpIx(c: LpCtx) {
  const d = splitPdas(c.integrator);
  const T = plinthTreasury();
  const labels = ["caller", "integrator", "vault", "launchlab_pool_state", "creator", "lock_authority", "fee_nft_account",
    "locked_liquidity", "cpmm_program", "cpmm_authority", "cpmm_pool_state", "lp_mint", "vault_token_0", "vault_token_1",
    "token_0_vault", "token_1_vault", "mint_0", "mint_1", "locked_lp_vault", "token_program", "token_program_2022",
    "memo_program", "lock_program", "creator_token_0", "creator_token_1", "integrator_token_0", "integrator_token_1",
    "plinth_treasury", "plinth_token_0", "plinth_token_1", "system_program", "associated_token_program"];
  const a = {
    feeNftAccount: ata(d.vault, c.feeNftMint, TOKEN_PROGRAM),
    lockedLiquidity: ll.lockedLiquidity(c.feeNftMint),
    vault0: ata(d.vault, c.mint0, c.prog0), vault1: ata(d.vault, c.mint1, c.prog1),
    lockedLpVault: ata(LOCK_AUTHORITY, c.lpMint, TOKEN_PROGRAM),
    creator0: ata(c.creator, c.mint0, c.prog0), creator1: ata(c.creator, c.mint1, c.prog1),
    integrator0: ata(c.integrator, c.mint0, c.prog0), integrator1: ata(c.integrator, c.mint1, c.prog1),
    plinth0: ata(T, c.mint0, c.prog0), plinth1: ata(T, c.mint1, c.prog1),
  };
  const keys = [
    m(c.caller, true, true), m(c.integrator), m(d.vault, false, true), m(c.launchlabPool), m(c.creator), m(LOCK_AUTHORITY),
    m(a.feeNftAccount, false, true), m(a.lockedLiquidity, false, true), m(CPMM_PROGRAM), m(CPMM_AUTHORITY),
    m(c.cpmmPool, false, true), m(c.lpMint, false, true), m(a.vault0, false, true), m(a.vault1, false, true),
    m(c.token0Vault, false, true), m(c.token1Vault, false, true), m(c.mint0), m(c.mint1), m(a.lockedLpVault, false, true),
    m(TOKEN_PROGRAM), m(TOKEN_2022_PROGRAM), m(MEMO_PROGRAM), m(LOCK_PROGRAM),
    m(a.creator0, false, true), m(a.creator1, false, true), m(a.integrator0, false, true), m(a.integrator1, false, true),
    m(T), m(a.plinth0, false, true), m(a.plinth1, false, true), m(SYSTEM_PROGRAM), m(ATA_PROGRAM),
  ];
  checkOrder("claim_lp", keys, labels);
  return { ix: new TransactionInstruction({ programId: d.programId, keys: [...keys, ...(c.tail ?? [])], data: Buffer.from([splitDisc("claim_lp")]) }), pdas: { ...d, ...a } };
}

/** Static addresses put in the ALT that shrinks the claim_lp tx (IDL tx_note). */
export function lpStaticAddresses(): PublicKey[] {
  return [splitProgramId(), LOCK_AUTHORITY, CPMM_PROGRAM, CPMM_AUTHORITY, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, MEMO_PROGRAM,
    LOCK_PROGRAM, plinthTreasury(), SYSTEM_PROGRAM, ATA_PROGRAM];
}

/** Instruction 3 claim_withheld. mint = Token-2022 transfer-fee base mint. tail = 3 owed pairs + Memo. */
export function claimWithheldIx(p: { caller: PublicKey; integrator: PublicKey; launchlabPool: PublicKey; creator: PublicKey; mint: PublicKey; tail?: AccountMeta[] }) {
  const d = splitPdas(p.integrator);
  const T = plinthTreasury();
  const labels = ["caller", "integrator", "vault", "launchlab_pool_state", "creator", "mint", "vault_mint_ata", "token_2022_program",
    "creator_ata", "integrator_ata", "plinth_treasury", "plinth_ata", "system_program", "associated_token_program"];
  const a = {
    vaultMintAta: ata(d.vault, p.mint, TOKEN_2022_PROGRAM), creatorAta: ata(p.creator, p.mint, TOKEN_2022_PROGRAM),
    integratorAta: ata(p.integrator, p.mint, TOKEN_2022_PROGRAM), plinthAta: ata(T, p.mint, TOKEN_2022_PROGRAM),
  };
  const keys = [
    m(p.caller, true, true), m(p.integrator), m(d.vault), m(p.launchlabPool), m(p.creator), m(p.mint, false, true),
    m(a.vaultMintAta, false, true), m(TOKEN_2022_PROGRAM), m(a.creatorAta, false, true), m(a.integratorAta, false, true),
    m(T), m(a.plinthAta, false, true), m(SYSTEM_PROGRAM), m(ATA_PROGRAM),
  ];
  checkOrder("claim_withheld", keys, labels);
  return { ix: new TransactionInstruction({ programId: d.programId, keys: [...keys, ...(p.tail ?? [])], data: Buffer.from([splitDisc("claim_withheld")]) }), pdas: { ...d, ...a, plinthTreasury: T } };
}

/** Instruction 4 withdraw_owed. memo = true puts Memo at accs[6] (for memo-required destinations; always added for Token-2022). */
export function withdrawOwedIx(p: { recipient: PublicKey; mint: PublicKey; tokenProgram: PublicKey; destination: PublicKey; memo: boolean }) {
  const d = { programId: splitProgramId() };
  const oa = owedAuthority(p.recipient, p.mint);
  const oata = ata(oa, p.mint, p.tokenProgram);
  const labels = ["recipient", "mint", "owed_authority", "owed_ata", "destination", "token_program"];
  const keys = [m(p.recipient, true, false), m(p.mint), m(oa), m(oata, false, true), m(p.destination, false, true), m(p.tokenProgram)];
  checkOrder("withdraw_owed", keys, labels);
  return { ix: new TransactionInstruction({ programId: d.programId, keys: p.memo ? [...keys, memoMeta()] : keys, data: Buffer.from([splitDisc("withdraw_owed")]) }), owedAuthority: oa, owedAta: oata };
}

/** Token-2022 HarvestWithheldTokensToMint [26, 4], permissionless. Accounts = mint (writable) + source token accounts (writable). */
export function harvestIx(mint: PublicKey, sources: PublicKey[]) {
  return new TransactionInstruction({ programId: TOKEN_2022_PROGRAM, data: Buffer.from([26, 4]), keys: [m(mint, false, true), ...sources.map((x) => m(x, false, true))] });
}

/** Memo tail account (claim_curve, claim_withheld). */
export { memoMeta };

/** Pool-specific claim_lp lookup table addresses: 11 static + owed-pair addresses (deduplicated). */
export function lpAltAddresses(owedPairs: { authority: PublicKey; ata: PublicKey }[]): PublicKey[] {
  const out: PublicKey[] = [];
  const seen = new Set<string>();
  for (const k of [...lpStaticAddresses(), ...owedPairs.flatMap((x) => [x.authority, x.ata])]) {
    if (seen.has(k.toBase58())) continue;
    seen.add(k.toBase58()); out.push(k);
  }
  return out;
}
