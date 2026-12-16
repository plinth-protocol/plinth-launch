"""Constants. Raydium IDs from raydium-io/raydium-sdk-V2 master src/common/programId.ts.
Seeds from the program IDL (program/IDL_PLINTH_SPLIT.json). Mirrors sdk/ts/src/constants.ts."""

LAUNCHLAB_PROGRAM_ID = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj"
LOCK_CPMM_PROGRAM_ID = "LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE"
CPMM_PROGRAM_ID = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
SYSTEM_PROGRAM_ID = "11111111111111111111111111111111"
COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111"
TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
METADATA_PROGRAM_ID = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"
MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
WSOL_MINT = "So11111111111111111111111111111111111111112"

# ---- DEPLOYMENT CONSTANTS (single place to change on day 16; mirror of sdk/ts/src/constants.ts) ----
# v1.0 (day 16): mainnet program ID and the owner's PLINTH treasury (public addresses only),
# matching program/IDL_PLINTH_SPLIT.json 1.0.0 and plinth_split_v10 .so (sha256 28c07a5b...).
DEPLOYMENT = "mainnet"
PLINTH_SPLIT_PROGRAM_ID: "str | None" = "EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ"
PLINTH_TREASURY: "str | None" = "3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA"

INTEGRATOR_SHARE_BPS = 7500
SHARE_DENOMINATOR = 10000

# Hosted keyless builder API (requests go to DEFAULT_BASE_URL + "/v1/..."). For a self-hosted or local API
# (api/, default listen address LOCAL_BASE_URL) pass base_url to PlinthClient.
DEFAULT_BASE_URL = "https://plinth-launch.atlas-edge.workers.dev/api"
LOCAL_BASE_URL = "http://127.0.0.1:8787"

SEED_ADMIN = b"admin"
SEED_VAULT = b"vault"
SEED_STATE = b"state"
SEED_PLATFORM_CONFIG = b"platform_config"

BASE_PROGRAM_ALLOWLIST = (
    SYSTEM_PROGRAM_ID,
    COMPUTE_BUDGET_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    ATA_PROGRAM_ID,
    LAUNCHLAB_PROGRAM_ID,
    LOCK_CPMM_PROGRAM_ID,
    CPMM_PROGRAM_ID,
    METADATA_PROGRAM_ID,
    MEMO_PROGRAM_ID,
)

ALT_PROGRAM_ID = "AddressLookupTab1e1111111111111111111111111"
BASE_PROGRAM_ALLOWLIST = tuple(BASE_PROGRAM_ALLOWLIST) + (ALT_PROGRAM_ID,)
