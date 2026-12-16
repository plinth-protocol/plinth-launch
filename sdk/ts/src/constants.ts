// PLINTH LAUNCH v1 constants.
// Source for Raydium program IDs: raydium-io/raydium-sdk-V2 master, src/common/programId.ts
//. Seeds: the program IDL (program/IDL_PLINTH_SPLIT.json).

export const LAUNCHLAB_PROGRAM_ID = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
export const LOCK_CPMM_PROGRAM_ID = "LockrWmn6K5twhz3y9w1dQERbmgSaRkfnTeTKbpofwE";
export const CPMM_PROGRAM_ID = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
export const COMPUTE_BUDGET_PROGRAM_ID = "ComputeBudget111111111111111111111111111111";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const METADATA_PROGRAM_ID = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

// ---- DEPLOYMENT CONSTANTS (single place to change on day 16) ----
// v1.0 (day 16): mainnet program ID and the owner's PLINTH treasury (public addresses only),
// matching program/IDL_PLINTH_SPLIT.json 1.0.0 and plinth_split_v10 .so (sha256 28c07a5b...).
// Python mirror: sdk/py/plinth_launch/constants.py. MCP and web use this package.
export const DEPLOYMENT: "local-test" | "mainnet" = "mainnet";
export const PLINTH_SPLIT_PROGRAM_ID: string | null = "EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ";
export const PLINTH_TREASURY: string | null = "3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA";

// Integrator share, basis points out of 10000. Integrator = floor(x*7500/10000),
// PLINTH = x - integrator (rounding dust to PLINTH).
export const INTEGRATOR_SHARE_BPS = 7500;
export const SHARE_DENOMINATOR = 10000;

// Hosted keyless builder API (requests go to DEFAULT_BASE_URL + "/v1/..."). For a self-hosted or local API
// (api/, default listen address LOCAL_BASE_URL) pass `baseUrl` to PlinthClient.
export const DEFAULT_BASE_URL = "https://plinth-launch.atlas-edge.workers.dev/api";
export const LOCAL_BASE_URL = "http://127.0.0.1:8787";

export const SEED_ADMIN = "admin";
export const SEED_VAULT = "vault";
export const SEED_STATE = "state";
export const SEED_PLATFORM_CONFIG = "platform_config";
