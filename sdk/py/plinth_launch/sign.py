from __future__ import annotations

import base64
from typing import Iterable, Protocol, runtime_checkable

import httpx
from solders.message import from_bytes_versioned, to_bytes_versioned
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.transaction import VersionedTransaction


@runtime_checkable
class Signer(Protocol):
    """Anything that can sign in the caller's own process: solders Keypair,
    a hardware/remote wallet wrapper, etc. The SDK never sees key bytes."""

    def pubkey(self) -> Pubkey: ...

    def sign_message(self, message: bytes) -> Signature: ...


def sign_tx(tx: VersionedTransaction, signer: Signer, extra_signers: Iterable[Signer] = ()) -> VersionedTransaction:
    msg = tx.message
    keys = list(msg.account_keys)
    n = msg.header.num_required_signatures
    if keys[0] != signer.pubkey():
        raise ValueError("signer is not the transaction fee payer")
    sigs = list(tx.signatures)
    if len(sigs) < n:
        sigs += [Signature.default()] * (n - len(sigs))
    payload = to_bytes_versioned(msg)
    for s in [signer, *extra_signers]:
        pk = s.pubkey()
        try:
            idx = keys.index(pk)
        except ValueError:
            raise ValueError(f"{pk} is not an account of this transaction") from None
        if idx >= n:
            raise ValueError(f"{pk} is not a required signer")
        sigs[idx] = s.sign_message(payload)
    return VersionedTransaction.populate(msg, sigs)


def send_signed(tx: VersionedTransaction, rpc_url: str, client: "httpx.Client | None" = None) -> str:
    n = tx.message.header.num_required_signatures
    keys = tx.message.account_keys
    for i in range(n):
        if tx.signatures[i] == Signature.default():
            raise ValueError(f"missing signature for {keys[i]}")
    body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "sendTransaction",
        "params": [base64.b64encode(bytes(tx)).decode(), {"encoding": "base64", "maxRetries": 3}],
    }
    c = client or httpx.Client(timeout=20)
    try:
        r = c.post(rpc_url, json=body)
        r.raise_for_status()
        out = r.json()
    finally:
        if client is None:
            c.close()
    if "error" in out:
        raise RuntimeError(f"sendTransaction failed: {out['error']}")
    return out["result"]


def confirm_signature(rpc_url: str, signature: str, timeout: float = 60.0, client: "httpx.Client | None" = None,
                      last_valid_block_height: "int | None" = None) -> None:
    """Waits for 'confirmed'; raises RuntimeError if the tx failed on-chain or did not confirm in time.
    v1.0.1: with last_valid_block_height (of the tx's OWN blockhash), also stops once the chain passed it."""
    import time

    c = client or httpx.Client(timeout=20)
    try:
        end = time.monotonic() + timeout
        expired = False
        while time.monotonic() < end and not expired:
            if last_valid_block_height is not None:
                bh = c.post(rpc_url, json={"jsonrpc": "2.0", "id": 1, "method": "getBlockHeight", "params": [{"commitment": "confirmed"}]}).json()
                expired = isinstance(bh.get("result"), int) and bh["result"] > last_valid_block_height
            r = c.post(rpc_url, json={"jsonrpc": "2.0", "id": 1, "method": "getSignatureStatuses",
                                      "params": [[signature], {"searchTransactionHistory": True}]}).json()
            st = (r.get("result") or {}).get("value", [None])[0]
            if st:
                if st.get("err") is not None:
                    raise RuntimeError(f"tx {signature} failed on-chain: {st['err']}")
                if st.get("confirmationStatus") in ("confirmed", "finalized"):
                    return
            if not expired:
                time.sleep(0.5)
        if expired:
            raise RuntimeError(f"tx {signature} not confirmed and its blockhash expired (block height > {last_valid_block_height})")
        raise RuntimeError(f"tx {signature} not confirmed within {timeout}s")
    finally:
        if client is None:
            c.close()


# ---- v1.0.1: blockhash refresh for multi-tx sequences ----

def _shortvec_len(n: int) -> int:
    return 1 if n < 0x80 else 2 if n < 0x4000 else 3


def blockhash_offset(tx: VersionedTransaction) -> int:
    """Byte offset of recent_blockhash in to_bytes_versioned(message) (legacy or v0)."""
    msg = tx.message
    n = len(msg.account_keys)
    raw = to_bytes_versioned(msg)
    prefix = 1 if raw[0] & 0x80 else 0
    return prefix + 3 + _shortvec_len(n) + 32 * n


def with_fresh_blockhash(tx: VersionedTransaction, blockhash: str) -> VersionedTransaction:
    """Copy of tx whose message differs ONLY in the 32 blockhash bytes (signatures cleared).
    The instruction-level allowlist result (match_templates / verify_tx never read the blockhash) is unchanged."""
    from solders.hash import Hash

    new = bytes(Hash.from_string(blockhash))
    before = bytes(to_bytes_versioned(tx.message))
    off = blockhash_offset(tx)
    if bytes(tx.message.recent_blockhash) != before[off:off + 32]:
        raise ValueError("blockhash not at the expected offset; refused")
    after = before[:off] + new + before[off + 32:]
    msg = from_bytes_versioned(after)
    if bytes(to_bytes_versioned(msg)) != after or str(msg.recent_blockhash) != blockhash:
        raise ValueError("blockhash refresh did not round-trip; refused")
    n = msg.header.num_required_signatures
    return VersionedTransaction.populate(msg, [Signature.default()] * n)


def rpc_call(rpc_url: str, method: str, params: list, client: "httpx.Client | None" = None):
    c = client or httpx.Client(timeout=20)
    try:
        out = c.post(rpc_url, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).json()
    finally:
        if client is None:
            c.close()
    if "error" in out:
        raise RuntimeError(f"{method} failed: {out['error']}")
    return out["result"]


def latest_blockhash(rpc_url: str) -> tuple:
    v = rpc_call(rpc_url, "getLatestBlockhash", [{"commitment": "confirmed"}])["value"]
    return v["blockhash"], int(v["lastValidBlockHeight"])


def wait_visible(rpc_url: str, key: str, timeout: float = 20.0, poll: float = 1.0, sleep=None) -> None:
    """Polls getAccountInfo at 'confirmed' until the account exists (created by the previous tx)."""
    import time

    sl = sleep or time.sleep
    waited = 0.0
    while True:
        v = rpc_call(rpc_url, "getAccountInfo", [key, {"encoding": "base64", "commitment": "confirmed"}])
        if (v or {}).get("value"):
            return
        if waited >= timeout:
            raise RuntimeError(f"account {key} created by the previous tx is not visible at 'confirmed' after {timeout}s; "
                               "stopped before sending the next tx (the previous tx is confirmed; retrying later is safe)")
        sl(poll)
        waited += poll
