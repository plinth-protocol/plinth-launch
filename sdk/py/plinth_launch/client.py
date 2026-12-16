"""Keyless PLINTH API client. Contract: build/api/API_SPEC.md v1.0 (2026-12-16)."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Optional

import httpx
from solders.keypair import Keypair
from solders.transaction import VersionedTransaction

from .constants import DEFAULT_BASE_URL, PLINTH_SPLIT_PROGRAM_ID, PLINTH_TREASURY
from .pda import assert_address, derive_integrator_pdas
from .sign import Signer, confirm_signature, latest_blockhash, send_signed, sign_tx, wait_visible, with_fresh_blockhash
from .verify import TxVerificationError, VerifyReport, decode_tx, verify_tx
from .policy import (MatchReport, alt_create_templates, claim_curve_templates, claim_lp_templates, claim_withheld_templates,
                     launch_templates, match_templates, register_templates, withdraw_owed_templates)
from .constants import WSOL_MINT

_UNSET = object()


class PlinthApiError(Exception):
    def __init__(self, status: int, body: Any, msg: str):
        super().__init__(msg)
        self.status = status
        self.body = body


@dataclass
class PreparedTx:
    response: dict
    tx: VersionedTransaction
    report: VerifyReport
    txs: list = None  # every tx to sign and send, in order (launch may be split: register, then launch)
    policy: list = None  # MatchReport per tx
    mint_keypair: Optional[Keypair] = None  # generated locally for launch, never sent
    notes: list = None
    # v1.0.1: recheck(i, tx) re-runs the same fee-payer/program checks and instruction templates on a replacement of txs[i]
    recheck: Optional[Callable[[int, VersionedTransaction], Any]] = None
    # v1.0.1: accounts that must be visible at 'confirmed' before txs[i] is sent
    wait_before: list = None


def _check_declared(resp: dict, rep: VerifyReport) -> None:
    fp = resp.get("feePayer")
    if fp is not None and fp != rep.fee_payer:
        raise TxVerificationError(f"API feePayer {fp} differs from message fee payer {rep.fee_payer}")
    sg = resp.get("signers")
    if sg is not None and list(sg) != rep.required_signers:
        raise TxVerificationError("API signers list differs from the message's required signers")


def _blen(s: str) -> int:
    return len(s.encode("utf-8"))


class PlinthClient:
    """API calls return unsigned txs; prepare_* also verify them locally before any signing."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        program_id=_UNSET,
        treasury=_UNSET,
        http: Optional[httpx.Client] = None,
        timeout: float = 20.0,
    ):
        self.base_url = base_url.rstrip("/")
        self.program_id = PLINTH_SPLIT_PROGRAM_ID if program_id is _UNSET else program_id
        self.treasury = PLINTH_TREASURY if treasury is _UNSET else treasury
        self._http = http or httpx.Client(timeout=timeout)

    # ---- transport ----
    def _call(self, method: str, path: str, body: Optional[dict] = None) -> Any:
        r = self._http.request(method, self.base_url + path, json=body)
        try:
            data = r.json() if r.content else None
        except ValueError:
            data = r.text
        if r.status_code >= 400:
            if isinstance(data, dict):
                m = f"{data.get('error')}" + (f" ({data['field']})" if data.get("field") else "")
            else:
                m = data
            raise PlinthApiError(r.status_code, data, f"PLINTH API {method} {path} -> {r.status_code}: {m}")
        return data

    @staticmethod
    def _norm(r: dict) -> dict:
        tx = r.get("tx") or r.get("transaction")
        if not isinstance(tx, str) or not tx:
            raise ValueError("API response has no tx")
        return {**r, "tx": tx}

    # ---- raw API ----
    def health(self) -> dict:
        return self._call("GET", "/v1/health")

    def build_launch(self, *, creator: str, base_mint: str, name: str, symbol: str, uri: str,
                     payer: Optional[str] = None, integrator: Optional[str] = None,
                     quote_mint: Optional[str] = None, global_config: Optional[str] = None,
                     initial_buy: Optional[int] = None, slippage_bps: Optional[int] = None,
                     **extra: Any) -> dict:
        """extra: curve, vesting, creatorFeeOn, platformMeta, computeUnitPrice (passed through as API_SPEC names)."""
        assert_address(creator, "creator")
        assert_address(base_mint, "base_mint")
        body: dict = {"creator": creator, "baseMint": base_mint, "name": name, "symbol": symbol, "uri": uri}
        for k, v, f in ((payer, "payer", "payer"), (integrator, "integrator", "integrator"),
                        (quote_mint, "quoteMint", "quote_mint"), (global_config, "globalConfig", "global_config")):
            if k is not None:
                body[v] = assert_address(k, f)
        if not (name and symbol and uri):
            raise ValueError("name, symbol and uri are required")
        if _blen(name) > 32 or _blen(symbol) > 10 or _blen(uri) > 200:
            raise ValueError("name <= 32 bytes, symbol <= 10 bytes, uri <= 200 bytes")
        if initial_buy is not None:
            if not isinstance(initial_buy, int) or initial_buy < 0:
                raise ValueError("initial_buy must be a non-negative int (quote atomic units)")
            ib: dict = {"amountIn": str(initial_buy)}
            if slippage_bps is not None:
                ib["slippageBps"] = int(slippage_bps)
            body["initialBuy"] = ib
        allowed = {"curve", "vesting", "creatorFeeOn", "platformMeta", "computeUnitPrice"}
        bad = set(extra) - allowed
        if bad:
            raise ValueError(f"unknown launch fields: {sorted(bad)}")
        body.update(extra)
        return self._norm(self._call("POST", "/v1/launch", body))

    def build_register(self, *, payer: str, integrator: str, name: Optional[str] = None,
                       web: Optional[str] = None, img: Optional[str] = None) -> dict:
        body = {"payer": assert_address(payer, "payer"), "integrator": assert_address(integrator, "integrator")}
        for k, v in (("name", name), ("web", web), ("img", img)):
            if v is not None:
                body[k] = v
        return self._norm(self._call("POST", "/v1/register", body))

    def build_claim(self, *, payer: str, integrator: str, kind: str, quote_mint: Optional[str] = None, pool: Optional[str] = None,
                    mint: Optional[str] = None, lookup_table: Optional[str] = None, sources: Optional[list] = None) -> dict:
        body = {"payer": assert_address(payer, "payer"), "integrator": assert_address(integrator, "integrator"), "kind": kind}
        if kind == "curve":
            body["quoteMint"] = assert_address(quote_mint, "quote_mint")
        elif kind == "lp":
            body["pool"] = assert_address(pool, "pool")
            if lookup_table:
                body["lookupTable"] = assert_address(lookup_table, "lookup_table")
        elif kind == "withheld":
            body["mint"] = assert_address(mint, "mint")
            if quote_mint:
                body["quoteMint"] = assert_address(quote_mint, "quote_mint")
            if pool:
                body["pool"] = assert_address(pool, "pool")
            if sources:
                if len(sources) > 20:
                    raise ValueError("sources: at most 20")
                body["sources"] = [assert_address(x, "sources") for x in sources]
        else:
            raise ValueError("kind must be 'curve', 'lp' or 'withheld'")
        return self._norm(self._call("POST", "/v1/claim", body))

    def quotes(self, search: Optional[str] = None, refresh: bool = False) -> list[dict]:
        r = self._call("GET", "/v1/quotes" + ("?refresh=1" if refresh else ""))
        allq = r if isinstance(r, list) else (r or {}).get("quotes", [])
        if not search:
            return allq
        s = search.lower()
        return [q for q in allq if s in str(q.get("quoteMint", "")).lower()
                or s in str(q.get("globalConfig", "")).lower() or s in str(q.get("symbol", "")).lower()]

    def integrator(self, addr: str) -> dict:
        assert_address(addr, "integrator")
        st = self._call("GET", f"/v1/integrator/{addr}")
        if self.program_id and isinstance(st, dict) and st.get("pdas"):
            local = derive_integrator_pdas(self.program_id, addr)
            want = {"admin": local.admin, "vault": local.vault, "state": local.state, "platformConfig": local.platform_config}
            for k, v in want.items():
                if st["pdas"].get(k) != v:
                    raise TxVerificationError(f"API {k} {st['pdas'].get(k)} differs from locally derived {v}")
        return st

    # ---- prepare = build + decode + exact instruction-level verification (audit H1) ----
    def _deployment(self) -> tuple[str, str]:
        if not self.program_id or not self.treasury:
            raise TxVerificationError("plinth_split program ID or PLINTH treasury not set; refusing to build or sign")
        return self.program_id, self.treasury

    def prepare_launch(self, *, creator: str, payer: Optional[str] = None, integrator: Optional[str] = None,
                       mint_keypair: Optional[Keypair] = None, **kw: Any) -> PreparedTx:
        prog, treasury = self._deployment()
        mint_kp = mint_keypair or Keypair()
        mint = str(mint_kp.pubkey())
        resp = self.build_launch(creator=creator, payer=payer, integrator=integrator, base_mint=mint, **kw)
        fee_payer = payer or creator
        ib = None
        if kw.get("initial_buy") is not None:
            ib = {"amountIn": str(kw["initial_buy"]), "slippageBps": kw.get("slippage_bps")}
        spec = {
            "program_id": prog, "payer": fee_payer, "creator": creator, "integrator": integrator or treasury, "base_mint": mint,
            "quote_mint": kw.get("quote_mint") or WSOL_MINT, "global_config": kw.get("global_config"), "name": kw["name"],
            "symbol": kw["symbol"], "uri": kw["uri"], "curve": kw.get("curve"), "vesting": kw.get("vesting"),
            "creator_fee_on": kw.get("creatorFeeOn"), "initial_buy": ib,
            "platform_meta_name": (kw.get("platformMeta") or {}).get("name"), "compute_unit_price": kw.get("computeUnitPrice"),
        }
        raw = resp.get("txs")
        items = [(x["tx"], x.get("purpose", "launch")) for x in raw] if isinstance(raw, list) and raw else [(resp["tx"], "launch")]
        if len(items) > 2 or items[-1][0] != resp["tx"]:
            raise TxVerificationError("unexpected txs list in response")
        if len(items) == 2 and items[0][1] != "register":
            raise TxVerificationError("first of two txs must be the register tx")
        notes: list = []
        txs, policy, rep = [], [], None

        def purpose_of(i: int) -> str:
            return "register" if len(items) == 2 and i == 0 else "launch"

        def check(i: int, tx, n: list):
            purpose = purpose_of(i)
            r = verify_tx(tx, fee_payer=fee_payer, program_id=prog, allowed_extra_signers=[mint] if purpose == "launch" else [])
            return r, match_templates(tx, launch_templates(spec, purpose, n))

        for i, (b64, _p) in enumerate(items):
            tx = decode_tx(b64)
            rep, pol = check(i, tx, notes)
            policy.append(pol)
            txs.append(tx)
        if mint not in rep.required_signers:
            raise TxVerificationError("launch tx does not require the new mint signature")
        rep.pda_checked = True
        _check_declared(resp, rep)

        def recheck(i: int, tx):
            if not 0 <= i < len(txs):
                raise TxVerificationError(f"recheck: no tx #{i}")
            r, pol = check(i, tx, [])
            if purpose_of(i) == "launch" and mint not in r.required_signers:
                raise TxVerificationError("launch tx does not require the new mint signature")
            if pol.matched != policy[i].matched:
                raise TxVerificationError(f"recheck: tx #{i} instruction list changed")
            return pol

        wait = [[derive_integrator_pdas(prog, spec["integrator"]).platform_config] if (i == 1 and len(items) == 2) else []
                for i in range(len(txs))]
        return PreparedTx(resp, txs[-1], rep, txs, policy, mint_kp, notes, recheck, wait)

    def prepare_register(self, *, payer: str, integrator: str, **kw: Any) -> PreparedTx:
        prog, _ = self._deployment()
        resp = self.build_register(payer=payer, integrator=integrator, **kw)
        tx = decode_tx(resp["tx"])
        rep = verify_tx(tx, fee_payer=payer, program_id=prog)
        pol = [match_templates(tx, register_templates(prog, payer, integrator, kw.get("name"), kw.get("web"), kw.get("img")))]
        rep.pda_checked = True
        _check_declared(resp, rep)
        return PreparedTx(resp, tx, rep, [tx], pol, None, [])

    def prepare_claim(self, *, payer: str, integrator: str, kind: str, lookup_tables: Optional[dict] = None,
                      rpc_url: Optional[str] = None, compute_unit_price: Optional[int] = None, creator: Optional[str] = None,
                      **kw: Any) -> PreparedTx:
        """lookup_tables: {table: [addresses]} you trust; rpc_url: fetch unknown tables from this RPC.
        Tables created in this response (claim_lp txs[0]) are taken from the verified extend instruction.
        The API's own `lookupTables` field is only cross-checked, never trusted."""
        prog, treasury = self._deployment()
        resp = self.build_claim(payer=payer, integrator=integrator, kind=kind, **kw)
        raw = resp.get("txs")
        items = raw if isinstance(raw, list) and raw else [{"tx": resp["tx"], "purpose": "claim"}]
        if len(items) > 2 or items[-1]["tx"] != resp["tx"]:
            raise TxVerificationError("unexpected txs list in claim response")
        txs, pol, created = [], [], {}
        if len(items) == 2:
            if kind != "lp" or items[0].get("purpose") != "alt":
                raise TxVerificationError("only claim_lp may be preceded by an address-lookup-table tx")
            alt_tx = decode_tx(items[0]["tx"])
            verify_tx(alt_tx, fee_payer=payer, program_id=prog)
            pol.append(match_templates(alt_tx, alt_create_templates(payer, created, compute_unit_price)))
            txs.append(alt_tx)
        tx = decode_tx(resp["tx"])
        rep = verify_tx(tx, fee_payer=payer, program_id=prog)
        tables = dict(lookup_tables or {})
        tables.update(created)
        for l in (getattr(tx.message, "address_table_lookups", None) or []):
            k = str(l.account_key)
            if k not in tables and rpc_url:
                tables[k] = fetch_lookup_table(rpc_url, k)
        for k, v in (resp.get("lookupTables") or {}).items():
            if k in tables and list(tables[k]) != list(v):
                raise TxVerificationError(f"API lookupTables[{k}] differs from the verified/fetched contents")
        if kind == "curve":
            tpls = claim_curve_templates(prog, treasury, payer, integrator, kw["quote_mint"], compute_unit_price)
        elif kind == "lp":
            tpls = claim_lp_templates(prog, treasury, payer, integrator, compute_unit_price)
        else:
            tpls = claim_withheld_templates(prog, treasury, payer, integrator, kw["mint"], kw.get("quote_mint"), creator, compute_unit_price)
        pol.append(match_templates(tx, tpls, tables))
        txs.append(tx)
        rep.pda_checked = True
        _check_declared(resp, rep)
        last = len(txs) - 1

        def recheck(i: int, t):
            if not 0 <= i <= last:
                raise TxVerificationError(f"recheck: no tx #{i}")
            verify_tx(t, fee_payer=payer, program_id=prog)
            m = match_templates(t, tpls, tables) if i == last else match_templates(t, alt_create_templates(payer, {}, compute_unit_price))
            if m.matched != pol[i].matched:
                raise TxVerificationError(f"recheck: tx #{i} instruction list changed")
            return m

        wait = [[str(l.account_key) for l in (getattr(t.message, "address_table_lookups", None) or [])] if (i == last and len(txs) == 2) else []
                for i, t in enumerate(txs)]
        return PreparedTx(resp, tx, rep, txs, pol, None, [], recheck, wait)

    def build_withdraw_owed(self, *, recipient: str, mint: str, destination: Optional[str] = None,
                            compute_unit_price: Optional[int] = None) -> dict:
        body = {"recipient": assert_address(recipient, "recipient"), "mint": assert_address(mint, "mint")}
        if destination:
            body["destination"] = assert_address(destination, "destination")
        if compute_unit_price is not None:
            body["computeUnitPrice"] = str(int(compute_unit_price))
        return self._norm(self._call("POST", "/v1/withdraw-owed", body))

    def prepare_withdraw_owed(self, *, recipient: str, mint: str, destination: Optional[str] = None,
                              token_program: Optional[str] = None, compute_unit_price: Optional[int] = None) -> PreparedTx:
        """v0.2: recipient (= signer = fee payer) withdraws its own owed balance to a token account it owns."""
        prog, _ = self._deployment()
        resp = self.build_withdraw_owed(recipient=recipient, mint=mint, destination=destination, compute_unit_price=compute_unit_price)
        tx = decode_tx(resp["tx"])
        rep = verify_tx(tx, fee_payer=recipient, program_id=prog)
        pol = [match_templates(tx, withdraw_owed_templates(prog, recipient, mint, token_program, destination, compute_unit_price))]
        rep.pda_checked = True
        _check_declared(resp, rep)
        return PreparedTx(resp, tx, rep, [tx], pol, None, [])

    # ---- one-call helpers (signer = creator = payer) ----
    def launch(self, signer: Signer, rpc_url: str, confirm: Optional[Callable[[str], None]] = None, **kw: Any) -> tuple[str, str]:
        """Returns (last signature, mint). A split launch sends the register tx, waits for confirmation (default: RPC polling)
        and for the platform config to be visible, then re-stamps the launch tx with a fresh blockhash and sends it."""
        sleep = kw.pop("_sleep", None)
        prep = self.prepare_launch(creator=str(signer.pubkey()), **kw)
        sigs = _send_sequence(prep, signer, rpc_url, confirm, "register", sleep)
        return sigs[-1], str(prep.mint_keypair.pubkey())

    def register(self, signer: Signer, rpc_url: str, integrator: str) -> str:
        prep = self.prepare_register(payer=str(signer.pubkey()), integrator=integrator)
        return send_signed(sign_tx(prep.tx, signer), rpc_url)

    def claim(self, signer: Signer, rpc_url: str, *, integrator: str, kind: str, confirm: Optional[Callable[[str], None]] = None, **kw: Any) -> str:
        kw.setdefault("rpc_url", rpc_url)
        prep = self.prepare_claim(payer=str(signer.pubkey()), integrator=integrator, kind=kind, **kw)
        return _send_sequence(prep, signer, rpc_url, confirm, "lookup table")[-1]

    def claim_withheld(self, signer: Signer, rpc_url: str, *, integrator: str, mint: str, **kw: Any) -> str:
        """v0.2: Harvest + claim_withheld for a Token-2022 transfer-fee base mint (creator / integrator / PLINTH split)."""
        return self.claim(signer, rpc_url, integrator=integrator, kind="withheld", mint=mint, **kw)

    def withdraw_owed(self, signer: Signer, rpc_url: str, *, mint: str, **kw: Any) -> str:
        """v0.2: the signer withdraws its own owed balance of `mint`."""
        prep = self.prepare_withdraw_owed(recipient=str(signer.pubkey()), mint=mint, **kw)
        return send_signed(sign_tx(prep.tx, signer), rpc_url)


def _send_sequence(prep: PreparedTx, signer: Signer, rpc_url: str, confirm: Optional[Callable[[str], None]], first_label: str,
                   sleep: Optional[Callable[[float], None]] = None) -> list:
    """v1.0.1: in order; every tx after the first gets a blockhash fetched right before signing (only the 32 blockhash
    bytes change), is re-checked against the same templates, and waits for accounts the previous tx created."""
    txs = prep.txs
    sigs: list = []
    for i, tx in enumerate(txs):
        last = i == len(txs) - 1
        lvbh = None
        if i > 0:
            for k in (prep.wait_before or [[] for _ in txs])[i]:
                wait_visible(rpc_url, k, sleep=sleep)
            bh, lvbh = latest_blockhash(rpc_url)
            tx = with_fresh_blockhash(tx, bh)
            prep.recheck(i, tx)
        extra = [prep.mint_keypair] if (last and prep.mint_keypair is not None) else []
        sig = send_signed(sign_tx(tx, signer, extra), rpc_url)
        sigs.append(sig)
        if not last:
            if lvbh is None and prep.response.get("recentBlockhash") == str(tx.message.recent_blockhash):
                lvbh = prep.response.get("lastValidBlockHeight")
            try:
                if confirm:
                    confirm(sig)
                else:
                    confirm_signature(rpc_url, sig, last_valid_block_height=lvbh)
            except Exception as e:
                raise RuntimeError(f"tx {i + 1}/{len(txs)} ({first_label}) failed: {e}; stopped, the next tx was not sent") from e
    return sigs


def fetch_lookup_table(rpc_url: str, key: str) -> list:
    """Address lookup table contents from an RPC (56-byte header, then 32-byte addresses; entries are append-only)."""
    import base64
    import httpx
    from solders.pubkey import Pubkey
    r = httpx.post(rpc_url, json={"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo", "params": [key, {"encoding": "base64"}]}, timeout=20).json()
    v = (r.get("result") or {}).get("value")
    if not v or v.get("owner") != "AddressLookupTab1e1111111111111111111111111":
        raise TxVerificationError(f"lookup table {key} not found")
    d = base64.b64decode(v["data"][0])
    return [str(Pubkey.from_bytes(d[o:o + 32])) for o in range(56, len(d), 32)]
