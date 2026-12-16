"""PLINTH LAUNCH keyless API client.

The API returns unsigned Solana transactions. The caller's own signer object
signs them. This package never accepts, stores, or transmits private keys.
"""

from .constants import (
    LAUNCHLAB_PROGRAM_ID,
    PLINTH_SPLIT_PROGRAM_ID,
    PLINTH_TREASURY,
    INTEGRATOR_SHARE_BPS,
    DEFAULT_BASE_URL,
    LOCAL_BASE_URL,
)
from .pda import IntegratorPdas, derive_integrator_pdas, is_valid_address, split_amount
from .verify import TxVerificationError, VerifyReport, verify_tx, decode_tx
from .sign import Signer, sign_tx, send_signed
from .client import PlinthClient, PlinthApiError, PreparedTx

__all__ = [
    "LAUNCHLAB_PROGRAM_ID",
    "PLINTH_SPLIT_PROGRAM_ID",
    "PLINTH_TREASURY",
    "INTEGRATOR_SHARE_BPS",
    "DEFAULT_BASE_URL",
    "LOCAL_BASE_URL",
    "IntegratorPdas",
    "derive_integrator_pdas",
    "is_valid_address",
    "split_amount",
    "TxVerificationError",
    "VerifyReport",
    "verify_tx",
    "decode_tx",
    "Signer",
    "sign_tx",
    "send_signed",
    "PlinthClient",
    "PlinthApiError",
    "PreparedTx",
]
__version__ = "1.0.0"
