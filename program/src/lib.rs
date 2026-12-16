//! plinth_split — PLINTH LAUNCH v1 split vault (Pinocchio 0.12).
//! Instructions: 0 register, 1 claim_curve, 2 claim_lp, 3 claim_withheld, 4 withdraw_owed. No admin or config-change instructions.
//! After the upgrade authority is burned, the split ratio, recipient and LaunchLab config are fixed forever.
#![allow(unexpected_cfgs)]
#![cfg_attr(target_os = "solana", no_std)]

pub mod split;

#[cfg(target_os = "solana")]
pub mod consts;
#[cfg(target_os = "solana")]
pub mod error;
#[cfg(target_os = "solana")]
pub mod processor;

#[cfg(target_os = "solana")]
mod entry {
    use pinocchio::{error::ProgramError, no_allocator, nostd_panic_handler, program_entrypoint, AccountView, Address, ProgramResult};
    // No heap (all CPI account arrays are fixed-size). std panic/format code is left out to shrink the program and thus deploy rent.
    program_entrypoint!(process_instruction, 48); // claim_lp 32 + up to 6 owed-account pairs (12)
    no_allocator!();
    nostd_panic_handler!();

    pub fn process_instruction(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
        match data.first() {
            Some(0) => crate::processor::register(program_id, accounts, data),
            Some(1) => crate::processor::claim_curve(program_id, accounts),
            Some(2) => crate::processor::claim_lp(program_id, accounts),
            Some(3) => crate::processor::claim_withheld(program_id, accounts),
            Some(4) => crate::processor::withdraw_owed(program_id, accounts),
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }
}
