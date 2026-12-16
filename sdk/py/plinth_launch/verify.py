from __future__ import annotations

import base64
from dataclasses import dataclass, field
from typing import Iterable, Optional

from solders.transaction import VersionedTransaction

from .constants import BASE_PROGRAM_ALLOWLIST, SYSTEM_PROGRAM_ID
from .pda import derive_integrator_pdas


class TxVerificationError(Exception):
    pass


@dataclass
class VerifyReport:
    fee_payer: str
    required_signers: list[str]
    programs: list[str]
    pda_checked: bool = False
    platform_config: Optional[str] = None
    vault: Optional[str] = None
    top_level_lamports_from_payer: int = 0
    uses_lookup_tables: bool = False
    recent_blockhash: str = ""
    extra: dict = field(default_factory=dict)


def decode_tx(tx_b64: str) -> VersionedTransaction:
    raw = base64.b64decode(tx_b64, validate=True)
    if not 0 < len(raw) <= 1232:
        raise TxVerificationError(f"transaction size out of range: {len(raw)}")
    return VersionedTransaction.from_bytes(raw)


def verify_tx(
    tx: VersionedTransaction,
    fee_payer: str,
    integrator: Optional[str] = None,
    program_id: Optional[str] = None,
    allowed_extra_signers: Iterable[str] = (),
    must_reference: Iterable[str] = ("platform_config",),
) -> VerifyReport:
    """Check an API-built tx before signing (same rules as the TS SDK)."""
    msg = tx.message
    keys = [str(k) for k in msg.account_keys]
    n_sig = msg.header.num_required_signatures
    if not keys:
        raise TxVerificationError("no account keys")
    if keys[0] != fee_payer:
        raise TxVerificationError(f"fee payer {keys[0]} is not the caller wallet {fee_payer}")
    required = keys[:n_sig]
    extra = set(allowed_extra_signers)
    for s in required[1:]:
        if s not in extra:
            raise TxVerificationError(f"unexpected required signer {s}")

    allow = set(BASE_PROGRAM_ALLOWLIST)
    if program_id:
        allow.add(program_id)
    programs: list[str] = []
    lamports = 0
    for ix in msg.instructions:
        if ix.program_id_index >= len(keys):
            raise TxVerificationError("program id resolved through a lookup table; refused")
        pid = keys[ix.program_id_index]
        if pid not in allow:
            raise TxVerificationError(f"program not on allowlist: {pid}")
        if pid not in programs:
            programs.append(pid)
        data = bytes(ix.data)
        accts = bytes(ix.accounts)
        if pid == SYSTEM_PROGRAM_ID and len(data) >= 12 and accts:
            kind = int.from_bytes(data[0:4], "little")
            if kind in (0, 2) and accts[0] == 0:
                lamports += int.from_bytes(data[4:12], "little")

    lookups = getattr(msg, "address_table_lookups", None) or []
    rep = VerifyReport(
        fee_payer=keys[0],
        required_signers=required,
        programs=programs,
        top_level_lamports_from_payer=lamports,
        uses_lookup_tables=len(lookups) > 0,
        recent_blockhash=str(msg.recent_blockhash),
    )
    if integrator and program_id:
        pdas = derive_integrator_pdas(program_id, integrator)
        for f in must_reference:
            want = getattr(pdas, f)
            if want not in keys:
                raise TxVerificationError(f"transaction does not reference the integrator's {f} {want}")
        rep.pda_checked = True
        rep.platform_config = pdas.platform_config
        rep.vault = pdas.vault
    return rep
