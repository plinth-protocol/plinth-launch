//! plinth_split instruction handlers: 0 register, 1 claim_curve, 2 claim_lp, 3 claim_withheld, 4 withdraw_owed.
//! There are no admin or config-change instructions. withdraw_owed lets a recipient withdraw only its own owed balance.
//! The lamports of vault (a system-owned PDA) are never spent anywhere.
use crate::{consts::*, error::E, split};
use pinocchio::{
    cpi::{invoke, invoke_signed, Seed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount as M, InstructionView},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};

// ---------- common helpers ----------

#[inline(always)]
fn req(c: bool, e: E) -> ProgramResult {
    if c { Ok(()) } else { Err(e.into()) }
}

#[inline(never)]
fn pda(seeds: &[&[u8]], program: &Address) -> (Address, u8) {
    Address::find_program_address(seeds, program)
}

#[inline(never)]
fn read_key(a: &AccountView, off: usize) -> Result<Address, ProgramError> {
    let d = a.try_borrow()?;
    let s = d.get(off..off + 32).ok_or(E::BadData)?;
    let mut k = [0u8; 32];
    k.copy_from_slice(s);
    Ok(Address::new_from_array(k))
}

#[inline(never)]
fn read_u64(a: &AccountView, off: usize) -> Result<u64, ProgramError> {
    let d = a.try_borrow()?;
    let s = d.get(off..off + 8).ok_or(E::BadData)?;
    let mut b = [0u8; 8];
    b.copy_from_slice(s);
    Ok(u64::from_le_bytes(b))
}

fn is_token_prog(k: &Address) -> bool {
    *k == TOKEN_PROGRAM || *k == TOKEN_2022_PROGRAM
}

/// Token account balance (includes the token-program ownership check).
#[inline(never)]
fn token_amount(a: &AccountView) -> Result<u64, ProgramError> {
    req(is_token_prog(&a.owner()), E::BadOwner)?;
    read_u64(a, TOKEN_ACC_AMOUNT)
}

#[inline(never)]
fn mint_decimals(mint: &AccountView) -> Result<u8, ProgramError> {
    req(is_token_prog(&mint.owner()), E::BadMint)?;
    let d = mint.try_borrow()?;
    Ok(*d.get(MINT_DECIMALS).ok_or(E::BadMint)?)
}

/// ATA create_idempotent (payer = caller). The ATA program re-derives the address from (wallet, token_program, mint) and checks it.
#[inline(never)]
fn ata_idem(
    payer: &AccountView, ata: &AccountView, wallet: &AccountView, mint: &AccountView,
    system: &AccountView, token_prog: &AccountView,
) -> ProgramResult {
    let metas = [
        M::writable_signer(payer.address()),
        M::writable(ata.address()),
        M::readonly(wallet.address()),
        M::readonly(mint.address()),
        M::readonly(system.address()),
        M::readonly(token_prog.address()),
    ];
    let ix = InstructionView { program_id: &ATA_PROGRAM, data: &[1u8], accounts: &metas };
    invoke(&ix, &[payer, ata, wallet, mint, system, token_prog])
}

/// TransferChecked (shared by Tokenkeg and Token-2022), signed by vault.
#[inline(never)]
fn transfer_checked(
    src: &AccountView, mint: &AccountView, dst: &AccountView, auth: &AccountView,
    token_prog: &AccountView, amount: u64, decimals: u8, signer: &Signer,
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let mut data = [0u8; 10];
    data[0] = 12;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    let metas = [
        M::writable(src.address()),
        M::readonly(mint.address()),
        M::writable(dst.address()),
        M::readonly_signer(auth.address()),
    ];
    let ix = InstructionView { program_id: token_prog.address(), data: &data, accounts: &metas };
    invoke_signed(&ix, &[src, mint, dst, auth], core::slice::from_ref(signer))
}

/// Finds a Token-2022 TLV extension (starting at 166, after the account-type byte at 165).
fn find_ext(d: &[u8], ty: u16) -> Option<&[u8]> {
    let mut o = T22_TLV_START;
    while o + 4 <= d.len() {
        let t = u16::from_le_bytes([d[o], d[o + 1]]);
        let l = u16::from_le_bytes([d[o + 2], d[o + 3]]) as usize;
        o += 4;
        if (t == 0 && l == 0) || o + l > d.len() {
            return None;
        }
        if t == ty {
            return Some(&d[o..o + l]);
        }
        o += l;
    }
    None
}

/// Token-2022 mints with an active transfer hook are rejected for settlement (hook accounts are not passed).
/// If the extension exists but program_id = 0, there is no hook, so it passes.
#[inline(never)]
fn reject_hook(mint: &AccountView) -> ProgramResult {
    if mint.owned_by(&TOKEN_2022_PROGRAM) {
        let d = mint.try_borrow()?;
        if let Some(e) = find_ext(&d, EXT_TRANSFER_HOOK) {
            if e.len() >= 64 && e[32..64].iter().any(|b| *b != 0) {
                return Err(E::TransferHookMint.into());
            }
        }
    }
    Ok(())
}

/// Recipient account state: 0 unusable, 1 pay directly, 2 payable but needs a preceding Memo (T22 MemoTransfer).
/// Usable when: owned by the token program, mint matches, owner = expected recipient, initialized and not frozen.
#[inline(never)]
fn usable(dst: &AccountView, wallet: &Address, mint: &Address, tp: &Address) -> Result<u8, ProgramError> {
    if !dst.owned_by(tp) {
        return Ok(0);
    }
    let d = dst.try_borrow()?;
    if d.len() < 165 {
        return Ok(0);
    }
    if &d[0..32] != mint.as_ref() || &d[TOKEN_ACC_OWNER..TOKEN_ACC_OWNER + 32] != wallet.as_ref() || d[TOKEN_ACC_STATE] != 1 {
        return Ok(0);
    }
    if *tp == TOKEN_2022_PROGRAM {
        if let Some(e) = find_ext(&d, EXT_MEMO_TRANSFER) {
            if e.first() == Some(&1) {
                return Ok(2);
            }
        }
    }
    Ok(1)
}

/// Memo CPI right before the transfer. Token-2022 MemoTransfer checks that the preceding sibling instruction at the same depth is a Memo.
#[inline(never)]
fn memo_cpi() -> ProgramResult {
    let ix = InstructionView { program_id: &MEMO_PROGRAM, data: b"plinth", accounts: &[] };
    let none: [&AccountView; 0] = [];
    invoke(&ix, &none)
}

/// Is the Memo program among the tx accounts? (a CPI target program must be in the tx account list)
fn has_memo(a: &[AccountView]) -> bool {
    a.iter().any(|x| *x.address() == MEMO_PROGRAM)
}

/// Shared settlement context.
pub struct Ctx<'a> {
    pub pid: &'a Address,
    pub caller: &'a AccountView,
    pub system: &'a AccountView,
    pub vault: &'a AccountView,
    pub rest: &'a [AccountView],
    pub memo: bool,
}

/// Sends amount to wallet. If the recipient account is unusable, sends it to the ATA (owed account) of the ["owed", wallet, mint] holder PDA.
/// The owed account is distinct from the vault ATA, so it never mixes into the balance/delta of later claims.
/// Returns the amount escrowed as owed (0 = paid normally). The owed-account pair (holder, its ATA) is located in the trailing accounts by PDA match.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn pay(
    c: &Ctx, src: &AccountView, mint: &AccountView, tp: &AccountView, wallet: &AccountView, dst: &AccountView,
    amount: u64, dec: u8, signer: &Signer,
) -> Result<u64, ProgramError> {
    if amount == 0 {
        return Ok(0);
    }
    // The recipient must be the canonical ATA(wallet, token_program, mint) (so a caller cannot divert someone else's share into owed).
    let (ata_k, _) = pda(&[wallet.address().as_ref(), tp.address().as_ref(), mint.address().as_ref()], &ATA_PROGRAM);
    req(*dst.address() == ata_k, E::BadAta)?;
    if !dst.owned_by(tp.address()) {
        // Recipient ATA does not exist yet: create it at the caller's expense (the ATA program re-derives and checks the address).
        ata_idem(c.caller, dst, wallet, mint, c.system, tp)?;
    }
    let u = usable(dst, wallet.address(), mint.address(), tp.address())?;
    if u == 1 || (u == 2 && c.memo) {
        if u == 2 {
            memo_cpi()?; // (a) memo-required recipient account: transfer right after the Memo CPI
        }
        transfer_checked(src, mint, dst, c.vault, tp, amount, dec, signer)?;
        return Ok(0);
    }
    let (oa_k, _) = pda(&[SEED_OWED, wallet.address().as_ref(), mint.address().as_ref()], c.pid);
    let mut j = 0usize;
    while j + 1 < c.rest.len() {
        if *c.rest[j].address() == oa_k {
            let (oa, oata) = (&c.rest[j], &c.rest[j + 1]);
            ata_idem(c.caller, oata, oa, mint, c.system, tp)?; // owed account = ATA(holder), re-derived and checked; rent paid by caller
            transfer_checked(src, mint, oata, c.vault, tp, amount, dec, signer)?;
            return Ok(amount);
        }
        j += 1;
    }
    Err(E::OwedAccountMissing.into())
}

/// Sends x as integrator 75 % / PLINTH 25 % (sum = x, dust to PLINTH). Returns (integrator share, PLINTH share, total owed).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn split_pay(
    c: &Ctx, src: &AccountView, mint: &AccountView, tp: &AccountView, integ: &AccountView, integ_ata: &AccountView,
    treasury: &AccountView, plinth_ata: &AccountView, x: u64, dec: u8, signer: &Signer,
) -> Result<(u64, u64, u64), ProgramError> {
    let (i, p) = split::split(x).ok_or(E::MathOverflow)?;
    let oi = pay(c, src, mint, tp, integ, integ_ata, i, dec, signer)?;
    let op = pay(c, src, mint, tp, treasury, plinth_ata, p, dec, signer)?;
    Ok((i, p, oi.checked_add(op).ok_or(E::MathOverflow)?))
}

/// Checks PoolState (LaunchLab or CPMM) owner, discriminator and length (L1).
#[inline(never)]
fn check_pool(a: &AccountView, owner: &Address, len: usize) -> ProgramResult {
    req(a.owned_by(owner), E::BadOwner)?;
    let d = a.try_borrow()?;
    req(d.len() >= len && d[0..8] == POOLSTATE_DISC, E::BadDiscriminator) // v0.3: accept larger accounts (all fixed offsets lie within the minimum length)
}

#[inline(never)]
fn log_u64s(tag: &str, v: &[u64]) {
    // Log for measurement/indexing: one tag line + sol_log_64 (5 hex values per line). No decimal formatting code, to keep size down.
    #[cfg(target_os = "solana")]
    unsafe {
        pinocchio::syscalls::sol_log_(tag.as_ptr(), tag.len() as u64);
        let mut k = 0;
        while k < v.len() {
            let g = |j: usize| if k + j < v.len() { v[k + j] } else { 0 };
            pinocchio::syscalls::sol_log_64_(g(0), g(1), g(2), g(3), g(4));
            k += 5;
        }
    }
    #[cfg(not(target_os = "solana"))]
    let _ = (tag, v);
}

// ---------- 0 register ----------

fn parse_str<'a>(d: &'a [u8], off: &mut usize, max: usize) -> Result<&'a [u8], ProgramError> {
    let lb = d.get(*off..*off + 4).ok_or(E::BadData)?;
    let len = u32::from_le_bytes([lb[0], lb[1], lb[2], lb[3]]) as usize;
    req(len <= max, E::StringTooLong)?;
    *off += 4;
    let s = d.get(*off..*off + len).ok_or(E::BadData)?;
    *off += len;
    Ok(s)
}

fn put_str(buf: &mut [u8], o: &mut usize, s: &[u8]) {
    buf[*o..*o + 4].copy_from_slice(&(s.len() as u32).to_le_bytes());
    *o += 4;
    buf[*o..*o + s.len()].copy_from_slice(s);
    *o += s.len();
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn create_cfg(
    admin: &AccountView, vault: &AccountView, cfg: &AccountView, cpswap: &AccountView, system: &AccountView,
    ik: &[u8], ab: u8, name: &[u8], web: &[u8], img: &[u8],
) -> ProgramResult {
        // PlatformParams(borsh): platform/creator/burn scale, fee_rate, name, web, img, creator_fee_rate, vesting_scale
        let mut buf = [0u8; 8 + 32 + 4 + 64 + 4 + 256 + 4 + 256 + 16];
        let mut o = 0usize;
        buf[0..8].copy_from_slice(&IX_CREATE_PLATFORM_CONFIG);
        o += 8;
        for v in [PLATFORM_SCALE, 0u64, 0u64, FEE_RATE] {
            buf[o..o + 8].copy_from_slice(&v.to_le_bytes());
            o += 8;
        }
        put_str(&mut buf, &mut o, name);
        put_str(&mut buf, &mut o, web);
        put_str(&mut buf, &mut o, img);
        for v in [0u64, 0u64] {
            buf[o..o + 8].copy_from_slice(&v.to_le_bytes());
            o += 8;
        }
        let metas = [
            M::writable_signer(admin.address()), // platform_admin(= create_account from)
            M::readonly(vault.address()),        // platform_fee_wallet
            M::readonly(vault.address()),        // platform_nft_wallet
            M::writable(cfg.address()),          // platform_config
            M::readonly(cpswap.address()),       // cpswap_config
            M::readonly(system.address()),       // system_program
            M::readonly(vault.address()),        // transfer_fee_extension_authority
            M::readonly(vault.address()),        // platform_vesting_wallet
        ];
        let ix = InstructionView { program_id: &LAUNCHLAB, data: &buf[..o], accounts: &metas };
        let abump = [ab];
        let seeds = [Seed::from(SEED_ADMIN), Seed::from(ik), Seed::from(&abump)];
        let signer = Signer::from(&seeds);
        invoke_signed(&ix, &[admin, vault, vault, cfg, cpswap, system, vault, vault], &[signer])
}

#[inline(never)]
pub fn register(pid: &Address, accs: &mut [AccountView], data: &[u8]) -> ProgramResult {
    if accs.len() < 9 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let payer = accs[0];
    let integrator = accs[1];
    let admin = accs[2];
    let vault = accs[3];
    let mut state = accs[4];
    let cfg = accs[5];
    let cpswap = accs[6];
    let system = accs[7];
    let launchlab = accs[8];

    req(payer.is_signer(), E::BadData)?;
    req(*system.address() == SYSTEM_PROGRAM, E::BadProgramId)?;
    req(*launchlab.address() == LAUNCHLAB, E::BadProgramId)?;
    req(*cpswap.address() == CPSWAP_CONFIG, E::BadCpswapConfig)?;

    let ik = integrator.address().as_ref();
    let (admin_k, ab) = pda(&[SEED_ADMIN, ik], pid);
    let (vault_k, vb) = pda(&[SEED_VAULT, ik], pid);
    let (state_k, sb) = pda(&[SEED_STATE, ik], pid);
    req(*admin.address() == admin_k, E::BadPda)?;
    req(*vault.address() == vault_k, E::BadPda)?;
    req(*state.address() == state_k, E::BadPda)?;
    let (cfg_k, _) = pda(&[SEED_PLATFORM_CONFIG, admin_k.as_ref()], &LAUNCHLAB);
    req(*cfg.address() == cfg_k, E::BadPda)?;

    // name/web/img: the args are used only if the integrator signed (prevents name squatting when someone else registers on its behalf).
    let (name, web, img): (&[u8], &[u8], &[u8]) = if integrator.is_signer() {
        let mut o = 1usize;
        let n = parse_str(data, &mut o, 64)?;
        let w = parse_str(data, &mut o, 256)?;
        let i = parse_str(data, &mut o, 256)?;
        (n, w, i)
    } else {
        (DEFAULT_NAME, b"", b"")
    };

    let rent = Rent::get()?;
    let mut created_cfg = false;

    // 1) LaunchLab platform config (only if missing). The admin PDA is the `from` of create_account, so rent is first sent payer → admin.
    if !(cfg.owned_by(&LAUNCHLAB) && cfg.data_len() > 0) {
        // If someone prefunded the platform_config address with lamports, LaunchLab (Anchor init) takes only the shortfall from admin.
        let need = rent.try_minimum_balance(PLATFORM_CONFIG_LEN)?.saturating_sub(cfg.lamports());
        let min0 = rent.try_minimum_balance(0)?;
        let have = admin.lamports();
        // M1: if the admin remainder after creation, left = have − need, is 0 < left < min0, the rent-state transition fails → top up by that much.
        let top = split::admin_topup(have, need, min0).ok_or(E::MathOverflow)?;
        if top > 0 {
            Transfer { from: &payer, to: &admin, lamports: top }.invoke()?;
        }
        create_cfg(&admin, &vault, &cfg, &cpswap, &system, ik, ab, name, web, img)?;
        created_cfg = true;
    }

    // 2) state (only if missing). A transfer+allocate+assign path ensures prefunded lamports cannot block it.
    if !state.owned_by(pid) {
        let need = rent.try_minimum_balance(STATE_LEN)?;
        let sbump = [sb];
        let seeds = [Seed::from(SEED_STATE), Seed::from(ik), Seed::from(&sbump)];
        let signer = Signer::from(&seeds);
        if state.lamports() == 0 {
            CreateAccount { from: &payer, to: &state, lamports: need, space: STATE_LEN as u64, owner: pid }
                .invoke_signed(&[signer])?;
        } else {
            let have = state.lamports();
            if have < need {
                Transfer { from: &payer, to: &state, lamports: need - have }.invoke()?;
            }
            Allocate { account: &state, space: STATE_LEN as u64 }.invoke_signed(core::slice::from_ref(&signer))?;
            Assign { account: &state, owner: pid }.invoke_signed(&[signer])?;
        }
        let slot = Clock::get()?.slot;
        let mut d = state.try_borrow_mut()?;
        d[0] = STATE_VERSION;
        d[1..33].copy_from_slice(ik);
        d[33] = ab;
        d[34] = vb;
        d[35] = sb;
        d[36..44].copy_from_slice(&slot.to_le_bytes());
    } else {
        // An existing state is only checked to belong to this integrator (idempotent).
        let d = state.try_borrow()?;
        req(d.len() == STATE_LEN && d[0] == STATE_VERSION && &d[1..33] == ik, E::BadData)?;
    }
    log_u64s("plinth:register cfg_created", &[created_cfg as u64]);
    Ok(())
}

// ---------- 1 claim_curve ----------

#[inline(never)]
pub fn claim_curve(pid: &Address, accs: &mut [AccountView]) -> ProgramResult {
    if accs.len() < 15 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let caller = accs[0];
    let integrator = accs[1];
    let vault = accs[2];
    let cfg = accs[3];
    let fee_auth = accs[4];
    let fee_vault = accs[5];
    let vault_ata = accs[6];
    let mint = accs[7];
    let token_prog = accs[8];
    let integ_ata = accs[9];
    let treasury = accs[10];
    let plinth_ata = accs[11];
    let system = accs[12];
    let ata_prog = accs[13];
    let launchlab = accs[14];

    req(caller.is_signer(), E::BadData)?;
    req(*system.address() == SYSTEM_PROGRAM, E::BadProgramId)?;
    req(*ata_prog.address() == ATA_PROGRAM, E::BadProgramId)?;
    req(*launchlab.address() == LAUNCHLAB, E::BadProgramId)?;
    req(*treasury.address() == PLINTH_TREASURY, E::BadTreasury)?;
    req(is_token_prog(token_prog.address()), E::BadProgramId)?;
    req(mint.owner() == *token_prog.address(), E::BadMint)?;

    let ik = integrator.address().as_ref();
    let (vault_k, vb) = pda(&[SEED_VAULT, ik], pid);
    req(*vault.address() == vault_k, E::BadPda)?;
    let (admin_k, _) = pda(&[SEED_ADMIN, ik], pid);
    let (cfg_k, _) = pda(&[SEED_PLATFORM_CONFIG, admin_k.as_ref()], &LAUNCHLAB);
    req(*cfg.address() == cfg_k, E::NotOurConfig)?;
    req(cfg.owned_by(&LAUNCHLAB), E::BadOwner)?;
    let (fv_k, _) = pda(&[SEED_FEE_VAULT, cfg_k.as_ref(), mint.address().as_ref()], &LAUNCHLAB);
    req(*fee_vault.address() == fv_k, E::BadPda)?;
    let (fa_k, _) = pda(&[SEED_FEE_VAULT_AUTH], &LAUNCHLAB);
    req(*fee_auth.address() == fa_k, E::BadPda)?;

    reject_hook(&mint)?;
    // Only the vault ATA is created idempotently at the caller's expense (vault lamports are not used). Recipient ATAs are checked/created/owed by pay.
    ata_idem(&caller, &vault_ata, &vault, &mint, &system, &token_prog)?;

    let vbump = [vb];
    let seeds = [Seed::from(SEED_VAULT), Seed::from(ik), Seed::from(&vbump)];
    let signer = Signer::from(&seeds);

    // If the LaunchLab fee vault holds a balance, claim it (skipped when missing or 0 → never locks).
    let mut claimed = 0u64;
    if is_token_prog(&fee_vault.owner()) && fee_vault.data_len() >= 72 {
        let fv_amt = read_u64(&fee_vault, TOKEN_ACC_AMOUNT)?;
        if fv_amt > 0 {
            let pre = token_amount(&vault_ata)?;
            let metas = [
                M::writable_signer(vault.address()),
                M::readonly(fee_auth.address()),
                M::readonly(cfg.address()),
                M::writable(fee_vault.address()),
                M::writable(vault_ata.address()),
                M::readonly(mint.address()),
                M::readonly(token_prog.address()),
                M::readonly(system.address()),
                M::readonly(ata_prog.address()),
            ];
            let ix = InstructionView { program_id: &LAUNCHLAB, data: &IX_CLAIM_PLATFORM_FEE_FROM_VAULT, accounts: &metas };
            invoke_signed(
                &ix,
                &[&vault, &fee_auth, &cfg, &fee_vault, &vault_ata, &mint, &token_prog, &system, &ata_prog],
                core::slice::from_ref(&signer),
            )?;
            claimed = token_amount(&vault_ata)?.checked_sub(pre).ok_or(E::MathOverflow)?;
        }
    }

    let dec = mint_decimals(&mint)?;
    let c = Ctx { pid, caller: &caller, system: &system, vault: &vault, rest: &accs[15..], memo: has_memo(&accs[15..]) };
    let x = token_amount(&vault_ata)?; // sweep: the whole vault ATA balance (owed funds live in separate accounts and are not included)
    let (i, p, owed) = split_pay(&c, &vault_ata, &mint, &token_prog, &integrator, &integ_ata, &treasury, &plinth_ata, x, dec, &signer)?;
    log_u64s("plinth:claim_curve claimed integ plinth owed", &[claimed, i, p, owed]);
    Ok(())
}

// ---------- 2 claim_lp ----------

#[inline(never)]
fn collect(a: &[AccountView], vault: &AccountView, signer: &Signer) -> ProgramResult {
    // a = accs[5..23]: lock_auth, nft_acc, locked_liq, cpmm_prog, cpmm_auth, cpmm_pool, lp_mint, v0, v1, pv0, pv1, m0, m1, locked_lp_vault, tkp, tkp22, memo, lock_prog
    let (lock_auth, nft_acc, locked_liq, cpmm_prog, cpmm_auth, cpmm_pool, lp_mint) = (&a[0], &a[1], &a[2], &a[3], &a[4], &a[5], &a[6]);
    let (v0, v1, pv0, pv1, m0, m1, locked_lp_vault, tkp, tkp22, memo) = (&a[7], &a[8], &a[9], &a[10], &a[11], &a[12], &a[13], &a[14], &a[15], &a[16]);
    {
        let mut data = [0u8; 16];
        data[..8].copy_from_slice(&IX_COLLECT_CP_FEE);
        data[8..].copy_from_slice(&u64::MAX.to_le_bytes());
        let metas = [
            M::readonly(lock_auth.address()),
            M::readonly_signer(vault.address()),
            M::writable(nft_acc.address()),
            M::writable(locked_liq.address()),
            M::readonly(cpmm_prog.address()),
            M::readonly(cpmm_auth.address()),
            M::writable(cpmm_pool.address()),
            M::writable(lp_mint.address()),
            M::writable(v0.address()),
            M::writable(v1.address()),
            M::writable(pv0.address()),
            M::writable(pv1.address()),
            M::readonly(m0.address()),
            M::readonly(m1.address()),
            M::writable(locked_lp_vault.address()),
            M::readonly(tkp.address()),
            M::readonly(tkp22.address()),
            M::readonly(memo.address()),
        ];
        let ix = InstructionView { program_id: &LOCK_PROGRAM, data: &data, accounts: &metas };
        invoke_signed(
            &ix,
            &[
                lock_auth, vault, nft_acc, locked_liq, cpmm_prog, cpmm_auth, cpmm_pool, lp_mint, v0, v1,
                pv0, pv1, m0, m1, locked_lp_vault, tkp, tkp22, memo,
            ],
            core::slice::from_ref(signer),
        )?;
    }
    Ok(())
}

#[inline(never)]
pub fn claim_lp(pid: &Address, accs: &mut [AccountView]) -> ProgramResult {
    if accs.len() < 32 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let caller = accs[0];
    let integrator = accs[1];
    let vault = accs[2];
    let ll_pool = accs[3];
    let creator = accs[4];
    let lock_auth = accs[5];
    let cpmm_prog = accs[8];
    let cpmm_auth = accs[9];
    let cpmm_pool = accs[10];
    let v0 = accs[12];
    let v1 = accs[13];
    let m0 = accs[16];
    let m1 = accs[17];
    let tkp = accs[19];
    let tkp22 = accs[20];
    let memo = accs[21];
    let lock_prog = accs[22];
    let c0 = accs[23];
    let c1 = accs[24];
    let i0 = accs[25];
    let i1 = accs[26];
    let treasury = accs[27];
    let p0 = accs[28];
    let p1 = accs[29];
    let system = accs[30];
    let ata_prog = accs[31];

    req(caller.is_signer(), E::BadData)?;
    req(*lock_auth.address() == LOCK_AUTHORITY, E::BadProgramId)?;
    req(*cpmm_prog.address() == CPMM_PROGRAM, E::BadProgramId)?;
    req(*cpmm_auth.address() == CPMM_AUTHORITY, E::BadProgramId)?;
    req(*tkp.address() == TOKEN_PROGRAM, E::BadProgramId)?;
    req(*tkp22.address() == TOKEN_2022_PROGRAM, E::BadProgramId)?;
    req(*memo.address() == MEMO_PROGRAM, E::BadProgramId)?;
    req(*lock_prog.address() == LOCK_PROGRAM, E::BadProgramId)?;
    req(*system.address() == SYSTEM_PROGRAM, E::BadProgramId)?;
    req(*ata_prog.address() == ATA_PROGRAM, E::BadProgramId)?;
    req(*treasury.address() == PLINTH_TREASURY, E::BadTreasury)?;

    let ik = integrator.address().as_ref();
    let (vault_k, vb) = pda(&[SEED_VAULT, ik], pid);
    req(*vault.address() == vault_k, E::BadPda)?;
    let (admin_k, _) = pda(&[SEED_ADMIN, ik], pid);
    let (cfg_k, _) = pda(&[SEED_PLATFORM_CONFIG, admin_k.as_ref()], &LAUNCHLAB);

    // LaunchLab pool: owner/discriminator/length, belongs to our config, creator matches.
    check_pool(&ll_pool, &LAUNCHLAB, LL_POOL_LEN)?;
    req(read_key(&ll_pool, LL_POOL_PLATFORM)? == cfg_k, E::NotOurConfig)?;
    req(read_key(&ll_pool, LL_POOL_CREATOR)? == *creator.address(), E::BadCreator)?;
    let ma = read_key(&ll_pool, LL_POOL_MINT_A)?;
    let mb = read_key(&ll_pool, LL_POOL_MINT_B)?;

    // CPMM pool: the same two mints (order as in CPMM).
    check_pool(&cpmm_pool, &CPMM_PROGRAM, CPMM_POOL_LEN)?;
    let k0 = read_key(&cpmm_pool, CPMM_POOL_MINT0)?;
    let k1 = read_key(&cpmm_pool, CPMM_POOL_MINT1)?;
    req(*m0.address() == k0 && *m1.address() == k1, E::BadMint)?;
    req((k0 == ma && k1 == mb) || (k0 == mb && k1 == ma), E::BadMint)?;

    let prog_of = |m: &AccountView| -> Result<AccountView, ProgramError> {
        let o = m.owner();
        if o == TOKEN_PROGRAM { Ok(tkp) } else if o == TOKEN_2022_PROGRAM { Ok(tkp22) } else { Err(E::BadMint.into()) }
    };
    let tp0 = prog_of(&m0)?;
    let tp1 = prog_of(&m1)?;

    reject_hook(&m0)?;
    reject_hook(&m1)?;
    // Only the 2 vault ATAs are created idempotently at the caller's expense. The 6 recipient ATAs are checked/created/owed by pay.
    ata_idem(&caller, &v0, &vault, &m0, &system, &tp0)?;
    ata_idem(&caller, &v1, &vault, &m1, &system, &tp1)?;

    let vbump = [vb];
    let seeds = [Seed::from(SEED_VAULT), Seed::from(ik), Seed::from(&vbump)];
    let signer = Signer::from(&seeds);

    let b0 = token_amount(&v0)?;
    let b1 = token_amount(&v1)?;
    collect(&accs[5..23], &vault, &signer)?;
    let d0 = token_amount(&v0)?.checked_sub(b0).ok_or(E::MathOverflow)?;
    let d1 = token_amount(&v1)?.checked_sub(b1).ok_or(E::MathOverflow)?;

    let dec0 = mint_decimals(&m0)?;
    let dec1 = mint_decimals(&m1)?;
    let c = Ctx { pid, caller: &caller, system: &system, vault: &vault, rest: &accs[32..], memo: true }; // memo = accs[21], already checked
    let cr0 = split::creator_half(d0);
    let cr1 = split::creator_half(d1);
    let oc0 = pay(&c, &v0, &m0, &tp0, &creator, &c0, cr0, dec0, &signer)?;
    let oc1 = pay(&c, &v1, &m1, &tp1, &creator, &c1, cr1, dec1, &signer)?;
    // The remainder is the whole vault ATA balance (sweep), split 75/25.
    let x0 = token_amount(&v0)?;
    let x1 = token_amount(&v1)?;
    let (ia, pa, oa) = split_pay(&c, &v0, &m0, &tp0, &integrator, &i0, &treasury, &p0, x0, dec0, &signer)?;
    let (ib, pb, ob) = split_pay(&c, &v1, &m1, &tp1, &integrator, &i1, &treasury, &p1, x1, dec1, &signer)?;
    let ow0 = oc0.checked_add(oa).ok_or(E::MathOverflow)?;
    let ow1 = oc1.checked_add(ob).ok_or(E::MathOverflow)?;
    log_u64s("plinth:claim_lp d0 d1 cr0 cr1 i0 p0 i1 p1 owed0 owed1", &[d0, d1, cr0, cr1, ia, pa, ib, pb, ow0, ow1]);
    Ok(())
}

// ---------- 3 claim_withheld ----------
// Permissionless. Withheld fees of Token-2022 transfer-fee mints issued under our config (withdraw_withheld_authority = vault)
// are received into the vault ATA via a vault-signed WithdrawWithheldTokensFromMint. The split applies only to the recovered amount d:
// creator ⌊d/2⌋, the remaining d − ⌊d/2⌋ split 75/25. The existing vault ATA balance is untouched (it belongs to the claim_lp/claim_curve sweep).
// Withheld amounts sitting in token accounts are first gathered to the mint by the caller with HarvestWithheldTokensToMint (permissionless) earlier in the same tx.
#[inline(never)]
pub fn claim_withheld(pid: &Address, accs: &mut [AccountView]) -> ProgramResult {
    if accs.len() < 14 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let caller = accs[0];
    let integrator = accs[1];
    let vault = accs[2];
    let ll_pool = accs[3];
    let creator = accs[4];
    let mint = accs[5];
    let vault_ata = accs[6];
    let tkp22 = accs[7];
    let c_ata = accs[8];
    let i_ata = accs[9];
    let treasury = accs[10];
    let p_ata = accs[11];
    let system = accs[12];
    let ata_prog = accs[13];

    req(caller.is_signer(), E::BadData)?;
    req(*tkp22.address() == TOKEN_2022_PROGRAM, E::BadProgramId)?;
    req(*system.address() == SYSTEM_PROGRAM, E::BadProgramId)?;
    req(*ata_prog.address() == ATA_PROGRAM, E::BadProgramId)?;
    req(*treasury.address() == PLINTH_TREASURY, E::BadTreasury)?;
    req(mint.owned_by(&TOKEN_2022_PROGRAM), E::NotToken2022)?;
    reject_hook(&mint)?;

    let ik = integrator.address().as_ref();
    let (vault_k, vb) = pda(&[SEED_VAULT, ik], pid);
    req(*vault.address() == vault_k, E::BadPda)?;
    let (admin_k, _) = pda(&[SEED_ADMIN, ik], pid);
    let (cfg_k, _) = pda(&[SEED_PLATFORM_CONFIG, admin_k.as_ref()], &LAUNCHLAB);

    // On-chain checks before fixing the creator: owner (LaunchLab), discriminator, length, platform_config match, base_mint (mintA) = mint.
    check_pool(&ll_pool, &LAUNCHLAB, LL_POOL_LEN)?;
    req(read_key(&ll_pool, LL_POOL_PLATFORM)? == cfg_k, E::NotOurConfig)?;
    req(read_key(&ll_pool, LL_POOL_MINT_A)? == *mint.address(), E::BadMint)?;
    req(read_key(&ll_pool, LL_POOL_CREATOR)? == *creator.address(), E::BadCreator)?;

    ata_idem(&caller, &vault_ata, &vault, &mint, &system, &tkp22)?;
    let vbump = [vb];
    let seeds = [Seed::from(SEED_VAULT), Seed::from(ik), Seed::from(&vbump)];
    let signer = Signer::from(&seeds);

    let pre = token_amount(&vault_ata)?;
    {
        let metas = [M::writable(mint.address()), M::writable(vault_ata.address()), M::readonly_signer(vault.address())];
        let ix = InstructionView { program_id: &TOKEN_2022_PROGRAM, data: &T22_WITHDRAW_WITHHELD_FROM_MINT, accounts: &metas };
        invoke_signed(&ix, &[&mint, &vault_ata, &vault], core::slice::from_ref(&signer))?;
    }
    let d = token_amount(&vault_ata)?.checked_sub(pre).ok_or(E::MathOverflow)?;
    let dec = mint_decimals(&mint)?;
    let c = Ctx { pid, caller: &caller, system: &system, vault: &vault, rest: &accs[14..], memo: has_memo(&accs[14..]) };
    let (cr, i, p) = split::withheld_split(d).ok_or(E::MathOverflow)?;
    let oc = pay(&c, &vault_ata, &mint, &tkp22, &creator, &c_ata, cr, dec, &signer)?;
    let oi = pay(&c, &vault_ata, &mint, &tkp22, &integrator, &i_ata, i, dec, &signer)?;
    let op = pay(&c, &vault_ata, &mint, &tkp22, &treasury, &p_ata, p, dec, &signer)?;
    let o = oi.checked_add(op).ok_or(E::MathOverflow)?;
    // Invariant: after recovery, vault ATA = balance before recovery (existing balance preserved).
    req(token_amount(&vault_ata)? == pre, E::MathOverflow)?;
    log_u64s("plinth:claim_withheld d creator integ plinth owed", &[d, cr, i, p, oc.checked_add(o).ok_or(E::MathOverflow)?]);
    Ok(())
}

// ---------- 4 withdraw_owed ----------
// With a single recipient signature, sends the recipient's entire owed balance to any token account owned by the recipient, same mint, not frozen.
#[inline(never)]
pub fn withdraw_owed(pid: &Address, accs: &mut [AccountView]) -> ProgramResult {
    if accs.len() < 6 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let recipient = accs[0];
    let mint = accs[1];
    let owed_auth = accs[2];
    let owed_ata = accs[3];
    let dst = accs[4];
    let tp = accs[5];
    req(recipient.is_signer(), E::BadData)?;
    req(is_token_prog(tp.address()) && mint.owned_by(tp.address()), E::BadMint)?;
    reject_hook(&mint)?;
    let (oa_k, ob) = pda(&[SEED_OWED, recipient.address().as_ref(), mint.address().as_ref()], pid);
    req(*owed_auth.address() == oa_k, E::BadPda)?;
    req(owed_ata.owned_by(tp.address()), E::BadOwner)?;
    req(read_key(&owed_ata, 0)? == *mint.address() && read_key(&owed_ata, TOKEN_ACC_OWNER)? == oa_k, E::BadAta)?;
    let u = usable(&dst, recipient.address(), mint.address(), tp.address())?;
    req(u == 1 || (u == 2 && has_memo(&accs[6..])), E::BadDestination)?;
    let amt = token_amount(&owed_ata)?;
    let dec = mint_decimals(&mint)?;
    let obump = [ob];
    let seeds = [
        Seed::from(SEED_OWED),
        Seed::from(recipient.address().as_ref()),
        Seed::from(mint.address().as_ref()),
        Seed::from(&obump),
    ];
    let signer = Signer::from(&seeds);
    if u == 2 && amt > 0 {
        memo_cpi()?;
    }
    transfer_checked(&owed_ata, &mint, &dst, &owed_auth, &tp, amt, dec, &signer)?;
    log_u64s("plinth:withdraw_owed amount", &[amt]);
    Ok(())
}
