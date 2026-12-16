from __future__ import annotations

import re
from dataclasses import dataclass

from solders.pubkey import Pubkey

from .constants import (
    INTEGRATOR_SHARE_BPS,
    LAUNCHLAB_PROGRAM_ID,
    SEED_ADMIN,
    SEED_PLATFORM_CONFIG,
    SEED_STATE,
    SEED_VAULT,
    SHARE_DENOMINATOR,
)

_B58 = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")


def is_valid_address(addr: object) -> bool:
    """base58, exactly 32 bytes, canonical encoding, not the all-zero key."""
    if not isinstance(addr, str) or not _B58.match(addr):
        return False
    try:
        pk = Pubkey.from_string(addr)
    except Exception:
        return False
    return str(pk) == addr and pk != Pubkey.default()


def assert_address(addr: object, field: str) -> str:
    if not is_valid_address(addr):
        raise ValueError(f"invalid Solana address for {field}: {addr!r}")
    return addr  # type: ignore[return-value]


@dataclass(frozen=True)
class IntegratorPdas:
    integrator: str
    admin: str
    vault: str
    state: str
    platform_config: str


def derive_integrator_pdas(program_id: str, integrator: str) -> IntegratorPdas:
    prog = Pubkey.from_string(assert_address(program_id, "program_id"))
    integ = Pubkey.from_string(assert_address(integrator, "integrator"))
    admin, _ = Pubkey.find_program_address([SEED_ADMIN, bytes(integ)], prog)
    vault, _ = Pubkey.find_program_address([SEED_VAULT, bytes(integ)], prog)
    state, _ = Pubkey.find_program_address([SEED_STATE, bytes(integ)], prog)
    cfg, _ = Pubkey.find_program_address(
        [SEED_PLATFORM_CONFIG, bytes(admin)], Pubkey.from_string(LAUNCHLAB_PROGRAM_ID)
    )
    return IntegratorPdas(str(integ), str(admin), str(vault), str(state), str(cfg))


def split_amount(x: int) -> tuple[int, int]:
    """(integrator, plinth): integrator = floor(x*7500/10000), dust to PLINTH."""
    if x < 0:
        raise ValueError("negative amount")
    integ = x * INTEGRATOR_SHARE_BPS // SHARE_DENOMINATOR
    return integ, x - integ
