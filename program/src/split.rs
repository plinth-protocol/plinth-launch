//! Pure arithmetic (unit and invariant tests run on host). All products in u128, subtractions checked.

pub const INTEGRATOR_BPS: u64 = 7_500;
pub const BPS_DENOM: u64 = 10_000;

/// Splits x into (integrator, PLINTH). integrator = ⌊x·7500/10000⌋, PLINTH = x − integrator (dust goes to PLINTH).
/// Since 7500/10000 = 3/4, for x = 4q + r: ⌊3x/4⌋ = 3q + ⌊3r/4⌋ (exact identity; no overflow without u128:
/// 3q ≤ 3·⌊u64::MAX/4⌋ < u64::MAX). Avoids the u128 division intrinsic (~5 KB) to reduce deploy rent.
/// Tests confirm equality with the u128 reference ⌊x·7500/10000⌋ over the full range (edges, 10k random, 20k proptest).
#[inline(always)]
pub fn split(x: u64) -> Option<(u64, u64)> {
    const _: () = assert!(INTEGRATOR_BPS * 4 == BPS_DENOM * 3); // changing the ratio requires changing this function
    let q = x / 4;
    let r = x % 4;
    let i = q.checked_mul(3)?.checked_add((r * 3) / 4)?;
    let p = x.checked_sub(i)?;
    Some((i, p))
}

/// Creator share of graduated-LP fees = ⌊d/2⌋. The rest remains subject to the split.
#[inline(always)]
pub fn creator_half(d: u64) -> u64 {
    d / 2
}

/// M1: payer → admin top-up at register. need = config rent − existing platform_config balance (saturating), have = existing admin balance.
/// If have < need: the shortfall (admin ends at 0 after creation). If have ≥ need and the remainder left after creation is 0 < left < min0: min0 − left.
/// Otherwise 0. All arithmetic is checked.
#[inline(always)]
pub fn admin_topup(have: u64, need: u64, min0: u64) -> Option<u64> {
    match have.checked_sub(need) {
        None => need.checked_sub(have),
        Some(left) if left > 0 && left < min0 => min0.checked_sub(left),
        Some(_) => Some(0),
    }
}

/// Distribution of the amount d recovered by claim_withheld: (creator ⌊d/2⌋, integrator, PLINTH). Sum = d.
#[inline(always)]
pub fn withheld_split(d: u64) -> Option<(u64, u64, u64)> {
    let cr = creator_half(d);
    let (i, p) = split(d.checked_sub(cr)?)?;
    Some((cr, i, p))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn edges() {
        assert_eq!(split(0), Some((0, 0)));
        assert_eq!(split(1), Some((0, 1))); // dust goes to PLINTH
        assert_eq!(split(2), Some((1, 1)));
        assert_eq!(split(3), Some((2, 1)));
        assert_eq!(split(4), Some((3, 1)));
        assert_eq!(split(100), Some((75, 25)));
        assert_eq!(split(10_000), Some((7_500, 2_500)));
        let m = u64::MAX;
        let (i, p) = split(m).unwrap();
        assert_eq!(i as u128, (m as u128) * 7500 / 10000);
        assert_eq!(i.checked_add(p), Some(m));
        assert_eq!(creator_half(0), 0);
        assert_eq!(creator_half(1), 0);
        assert_eq!(creator_half(3), 1);
        assert_eq!(creator_half(u64::MAX), u64::MAX / 2);
    }

    /// Properties of the split: sum = x, integrator share is exactly floored, PLINTH ≥ 25 %, dust < 1 unit.
    fn check(x: u64) {
        let (i, p) = split(x).expect("never overflows");
        assert_eq!(i as u128 + p as u128, x as u128);
        assert_eq!(i as u128, (x as u128 * 7500) / 10000);
        // PLINTH ≥ exact 25 %, and the excess (dust) < 1
        assert!((p as u128) * 10000 >= (x as u128) * 2500);
        assert!((p as u128) * 10000 < (x as u128) * 2500 + 10000);
    }

    /// claim_lp path model: creator gets ⌊d/2⌋ of d, the rest (including existing balance b) splits 75/25. Total paid = b + d, vault ends at 0.
    fn lp_path(b: u64, d: u64) {
        let total = b.checked_add(d);
        if total.is_none() { return; }
        let total = total.unwrap();
        let c = creator_half(d);
        let rest = total - c;
        let (i, p) = split(rest).unwrap();
        assert_eq!(c as u128 + i as u128 + p as u128, total as u128);
        assert!(c as u128 * 2 <= d as u128 && (c as u128) * 2 + 1 >= d as u128);
    }

    #[test]
    fn random_10k_split_and_lp() {
        // deterministic xorshift, 10k iterations + values near range edges
        let mut s: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut n = 0u32;
        for _ in 0..10_000 {
            s ^= s << 13; s ^= s >> 7; s ^= s << 17;
            let x = match s % 4 { 0 => s, 1 => s % 1_000, 2 => s % 1_000_000_000_000, _ => u64::MAX - (s % 1000) };
            check(x);
            s ^= s << 13; s ^= s >> 7; s ^= s << 17;
            lp_path(x / 2, s >> 1);
            n += 1;
        }
        assert_eq!(n, 10_000);
    }

    #[test]
    fn repeat_calls_never_lock() {
        // Repeated calls: each call pays out the whole vault balance, so the next call sees 0 → 0,0 (not a failure).
        let mut vault = 12_345u64;
        for _ in 0..5 {
            let (i, p) = split(vault).unwrap();
            vault -= i + p;
            assert_eq!(vault, 0);
        }
        assert_eq!(split(vault), Some((0, 0)));
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(20_000))]
        #[test]
        fn prop_split(x in any::<u64>()) { check(x); }
        #[test]
        fn prop_lp(b in any::<u64>(), d in any::<u64>()) { lp_path(b, d); }
    }

    // ---------- v0.2 ----------
    /// M1 per case: admin remainder after top-up (have + top − need) must be 0 or ≥ min0 (condition for a successful rent-state transition).
    fn m1_ok(have: u64, need: u64, min0: u64) {
        let top = admin_topup(have, need, min0).expect("no underflow");
        let after = (have as u128) + (top as u128) - (need as u128);
        assert!(after == 0 || after >= min0 as u128, "have={have} need={need} min0={min0} top={top}");
    }
    #[test]
    fn m1_cases() {
        let (need, min0) = (2_760_400u64, 329_600u64); // mainnet rent (944 B, 0 B)
        for have in [0, 1, min0, need - 1, need, need + 1, need + min0 / 2, need + min0 - 1, need + min0, need + min0 + 1,
                     1_000_000_000, u64::MAX] {
            m1_ok(have, need, min0);
        }
        assert_eq!(admin_topup(need + 1, need, min0), Some(min0 - 1)); // A3: remainder 1 → top up min0−1
        assert_eq!(admin_topup(need + min0 / 2, need, min0), Some(min0 - min0 / 2)); // A1
        assert_eq!(admin_topup(need, need, min0), Some(0)); // exactly rent
        assert_eq!(admin_topup(1_000_000_000, need, min0), Some(0)); // 1 SOL
        assert_eq!(admin_topup(1, need, min0), Some(need - 1));
        assert_eq!(admin_topup(5, 0, min0), Some(min0 - 5)); // need is 0 when the config address was prefunded
    }
    /// Owed accounting model: pay each recipient if its account is usable, otherwise escrow as owed. Inflow = paid + owed, vault balance 0.
    fn owed_model(x: u64, usable_i: bool, usable_p: bool) {
        let (i, p) = split(x).unwrap();
        let (mut paid, mut owed) = (0u128, 0u128);
        if usable_i { paid += i as u128 } else { owed += i as u128 }
        if usable_p { paid += p as u128 } else { owed += p as u128 }
        assert_eq!(paid + owed, x as u128);
    }
    #[test]
    fn withheld_split_edges() {
        for d in [0u64, 1, 2, 3, 4, 5, 7, 100, u64::MAX] {
            let (c, i, p) = withheld_split(d).unwrap();
            assert_eq!(c as u128 + i as u128 + p as u128, d as u128);
            assert_eq!(c, d / 2);
        }
    }
    proptest! {
        #![proptest_config(ProptestConfig::with_cases(20_000))]
        #[test]
        fn prop_m1(have in any::<u64>(), need in 0u64..=10_000_000_000, min0 in 1u64..=2_000_000) { m1_ok(have, need, min0); }
        #[test]
        fn prop_owed(x in any::<u64>(), a in any::<bool>(), b in any::<bool>()) { owed_model(x, a, b); }
        #[test]
        fn prop_withheld(d in any::<u64>(), pre in any::<u64>()) {
            // Only the recovered amount is distributed: the existing balance pre stays (total paid = d).
            let (c, i, p) = withheld_split(d).unwrap();
            prop_assert_eq!(c as u128 + i as u128 + p as u128, d as u128);
            let vault_after = (pre as u128 + d as u128) - (c as u128 + i as u128 + p as u128);
            prop_assert_eq!(vault_after, pre as u128);
        }
    }
}
