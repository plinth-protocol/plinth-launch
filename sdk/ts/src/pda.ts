import { PublicKey } from "@solana/web3.js";
import {
  LAUNCHLAB_PROGRAM_ID,
  SEED_ADMIN,
  SEED_PLATFORM_CONFIG,
  SEED_STATE,
  SEED_VAULT,
  INTEGRATOR_SHARE_BPS,
  SHARE_DENOMINATOR,
} from "./constants.js";

export interface IntegratorPdas {
  integrator: string;
  admin: string;
  vault: string;
  state: string;
  platformConfig: string;
}

/** Strict Solana address check: base58, decodes to exactly 32 bytes, not the all-zero key. */
export function isValidAddress(addr: unknown): addr is string {
  if (typeof addr !== "string") return false;
  if (addr.length < 32 || addr.length > 44) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(addr)) return false;
  try {
    const pk = new PublicKey(addr);
    if (pk.toBase58() !== addr) return false;
    return !pk.equals(PublicKey.default);
  } catch {
    return false;
  }
}

export function assertAddress(addr: unknown, field: string): string {
  if (!isValidAddress(addr)) {
    throw new Error(`invalid Solana address for ${field}: ${String(addr)}`);
  }
  return addr;
}

/**
 * Deterministic PDAs for an integrator (V1_SPEC_ADDENDUM_D3 section 3).
 * admin = ["admin", integrator], vault = ["vault", integrator],
 * state = ["state", integrator] under plinth_split;
 * platformConfig = ["platform_config", admin] under LaunchLab.
 */
export function deriveIntegratorPdas(programId: string, integrator: string): IntegratorPdas {
  const prog = new PublicKey(assertAddress(programId, "programId"));
  const integ = new PublicKey(assertAddress(integrator, "integrator"));
  const [admin] = PublicKey.findProgramAddressSync([Buffer.from(SEED_ADMIN), integ.toBuffer()], prog);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from(SEED_VAULT), integ.toBuffer()], prog);
  const [state] = PublicKey.findProgramAddressSync([Buffer.from(SEED_STATE), integ.toBuffer()], prog);
  const [platformConfig] = PublicKey.findProgramAddressSync(
    [Buffer.from(SEED_PLATFORM_CONFIG), admin.toBuffer()],
    new PublicKey(LAUNCHLAB_PROGRAM_ID),
  );
  return {
    integrator: integ.toBase58(),
    admin: admin.toBase58(),
    vault: vault.toBase58(),
    state: state.toBase58(),
    platformConfig: platformConfig.toBase58(),
  };
}

/** Same split formula as the on-chain program: integrator floor 75 %, dust to PLINTH. */
export function splitAmount(x: bigint): { integrator: bigint; plinth: bigint } {
  if (x < 0n) throw new Error("negative amount");
  const integrator = (x * BigInt(INTEGRATOR_SHARE_BPS)) / BigInt(SHARE_DENOMINATOR);
  return { integrator, plinth: x - integrator };
}
