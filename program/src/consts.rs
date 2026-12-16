use pinocchio::Address;

/// PLINTH treasury address (mainnet). Compiled into the program; immutable after the upgrade authority was burned.
pub const PLINTH_TREASURY: Address = Address::from_str_const("3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA");

pub const LAUNCHLAB: Address = Address::from_str_const("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
pub const LOCK_PROGRAM: Address = Address::from_str_const("LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE");
pub const LOCK_AUTHORITY: Address = Address::from_str_const("3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH");
pub const CPMM_PROGRAM: Address = Address::from_str_const("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const CPMM_AUTHORITY: Address = Address::from_str_const("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL");
/// CPMM AmmConfig index 0 (0.25 % trade fee). Fee tier of the pool after graduation.
pub const CPSWAP_CONFIG: Address = Address::from_str_const("D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2");
pub const TOKEN_PROGRAM: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const ATA_PROGRAM: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const MEMO_PROGRAM: Address = Address::from_str_const("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
pub const SYSTEM_PROGRAM: Address = Address::from_str_const("11111111111111111111111111111111");

// LaunchLab instruction discriminators (Anchor 8 bytes)
pub const IX_CREATE_PLATFORM_CONFIG: [u8; 8] = [0xb0, 0x5a, 0xc4, 0xaf, 0xfd, 0x71, 0xdc, 0x14];
pub const IX_CLAIM_PLATFORM_FEE_FROM_VAULT: [u8; 8] = [0x75, 0xf1, 0xc6, 0xa8, 0xf8, 0xda, 0x50, 0x1d];
pub const IX_COLLECT_CP_FEE: [u8; 8] = [0x08, 0x1e, 0x33, 0xc7, 0xd1, 0xb8, 0xf7, 0x85];

// Fixed config values
pub const FEE_RATE: u64 = 10_000; // 100 bp (unit 1e-6)
pub const PLATFORM_SCALE: u64 = 1_000_000;
pub const PLATFORM_CONFIG_LEN: usize = 944;

// Seeds
pub const SEED_ADMIN: &[u8] = b"admin";
pub const SEED_VAULT: &[u8] = b"vault";
pub const SEED_STATE: &[u8] = b"state";
pub const SEED_PLATFORM_CONFIG: &[u8] = b"platform_config";
pub const SEED_FEE_VAULT: &[u8] = b"platform_fee_vault_seed";
pub const SEED_FEE_VAULT_AUTH: &[u8] = b"platform_fee_vault_auth_seed";

// state account
pub const STATE_LEN: usize = 44;
pub const STATE_VERSION: u8 = 1;

// Offsets in external accounts (SDK layout, checked against live accounts)
pub const LL_POOL_PLATFORM: usize = 173;
pub const LL_POOL_MINT_A: usize = 205;
pub const LL_POOL_MINT_B: usize = 237;
pub const LL_POOL_CREATOR: usize = 333;
pub const CPMM_POOL_MINT0: usize = 168;
pub const CPMM_POOL_MINT1: usize = 200;
pub const TOKEN_ACC_MINT: usize = 0;
pub const TOKEN_ACC_AMOUNT: usize = 64;
pub const MINT_DECIMALS: usize = 44;

pub const DEFAULT_NAME: &[u8] = b"PLINTH";

// ---------- added in v0.2 ----------
pub const SEED_OWED: &[u8] = b"owed";
/// Anchor account discriminator sha256("account:PoolState")[..8] — LaunchLab and CPMM use the same name, hence the same value.
pub const POOLSTATE_DISC: [u8; 8] = [0xf7, 0xed, 0xe3, 0xf5, 0xd7, 0xc3, 0xde, 0x46];
pub const LL_POOL_LEN: usize = 429;
pub const CPMM_POOL_LEN: usize = 637;
// Token-2022 extensions (TLV, starting at 166, after the account-type byte at 165)
pub const T22_TLV_START: usize = 166;
pub const EXT_MEMO_TRANSFER: u16 = 8;
pub const EXT_TRANSFER_HOOK: u16 = 14;
// Token account fields
pub const TOKEN_ACC_OWNER: usize = 32;
pub const TOKEN_ACC_STATE: usize = 108; // 0 uninitialized, 1 initialized, 2 frozen
// Token-2022 TransferFeeExtension(26) / WithdrawWithheldTokensFromMint(2)
pub const T22_WITHDRAW_WITHHELD_FROM_MINT: [u8; 2] = [26, 2];
