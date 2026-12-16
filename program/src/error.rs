use pinocchio::error::ProgramError;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum E {
    BadProgramId = 6000,
    BadPda = 6001,
    BadOwner = 6002,
    NotOurConfig = 6003,
    BadAta = 6004,
    BadMint = 6005,
    BadCreator = 6006,
    StringTooLong = 6007,
    BadData = 6008,
    MathOverflow = 6009,
    BadTreasury = 6010,
    BadCpswapConfig = 6011,
    TransferHookMint = 6012,
    OwedAccountMissing = 6013,
    BadDiscriminator = 6014,
    NotToken2022 = 6015,
    BadDestination = 6016,
}

impl From<E> for ProgramError {
    fn from(e: E) -> Self {
        ProgramError::Custom(e as u32)
    }
}
