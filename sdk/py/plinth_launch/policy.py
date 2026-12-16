"""Exact per-instruction allowlist (fix for audit H1). Mirror of sdk/ts/src/policy.ts.

The SDK rebuilds, from the caller's own inputs, the instructions a transaction may
contain and matches the API's transaction against them instruction by instruction:
program, data, every account position, and message-level signer/writable flags.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field
from typing import Callable, Optional

from solders.pubkey import Pubkey
from solders.transaction import VersionedTransaction

from .constants import (
    ATA_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, CPMM_PROGRAM_ID, LAUNCHLAB_PROGRAM_ID, LOCK_CPMM_PROGRAM_ID,
    MEMO_PROGRAM_ID, METADATA_PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, WSOL_MINT,
)
from .pda import derive_integrator_pdas
from .verify import TxVerificationError

RENT_SYSVAR = "SysvarRent111111111111111111111111111111111"
CPSWAP_CONFIG = "D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"
LOCK_AUTHORITY = "3f7GcQFG397GAaEnv51zR6tsTVihYRydnydDD1cXekxH"
CPMM_AUTHORITY = "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL"
DISC_INIT_V2 = bytes.fromhex("4399af27da102620")
DISC_BUY = bytes.fromhex("faea0d7bd59c13ec")
TOKEN_PROGS = (TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID)
MAX_CU_LIMIT = 1_400_000
MAX_CU_PRICE = 50_000_000


class PolicyError(TxVerificationError):
    pass


def _pda(seeds: list[bytes], prog: str) -> str:
    return str(Pubkey.find_program_address(seeds, Pubkey.from_string(prog))[0])


def _b(a: str) -> bytes:
    return bytes(Pubkey.from_string(a))


def ata(owner: str, mint: str, token_program: str = TOKEN_PROGRAM_ID) -> str:
    return _pda([_b(owner), _b(token_program), _b(mint)], ATA_PROGRAM_ID)


class ll:
    authority = staticmethod(lambda: _pda([b"vault_auth_seed"], LAUNCHLAB_PROGRAM_ID))
    event_authority = staticmethod(lambda: _pda([b"__event_authority"], LAUNCHLAB_PROGRAM_ID))
    pool = staticmethod(lambda base, quote: _pda([b"pool", _b(base), _b(quote)], LAUNCHLAB_PROGRAM_ID))
    pool_vault = staticmethod(lambda pool, mint: _pda([b"pool_vault", _b(pool), _b(mint)], LAUNCHLAB_PROGRAM_ID))
    platform_fee_vault = staticmethod(lambda cfg, q: _pda([b"platform_fee_vault_seed", _b(cfg), _b(q)], LAUNCHLAB_PROGRAM_ID))
    platform_fee_vault_auth = staticmethod(lambda: _pda([b"platform_fee_vault_auth_seed"], LAUNCHLAB_PROGRAM_ID))
    creator_fee_vault = staticmethod(lambda c, q: _pda([b"creator_fee_vault_seed", _b(c), _b(q)], LAUNCHLAB_PROGRAM_ID))
    global_config = staticmethod(lambda q, ct=0, idx=0: _pda([b"global_config", _b(q), bytes([ct]), idx.to_bytes(2, "big")], LAUNCHLAB_PROGRAM_ID))
    metadata = staticmethod(lambda mint: _pda([b"metadata", _b(METADATA_PROGRAM_ID), _b(mint)], METADATA_PROGRAM_ID))


def _bstr(s: str) -> bytes:
    b = s.encode("utf-8")
    return struct.pack("<I", len(b)) + b


def register_data(integrator_signs: bool, name=None, web=None, img=None) -> bytes:
    if not integrator_signs:
        return b"\x00"
    return b"\x00" + _bstr(name if name is not None else "PLINTH") + _bstr(web or "") + _bstr(img or "")


class _Reader:
    def __init__(self, b: bytes):
        self.b, self.o = b, 0

    def take(self, n):
        if self.o + n > len(self.b):
            raise ValueError("short data")
        v = self.b[self.o:self.o + n]
        self.o += n
        return v

    def u8(self): return self.take(1)[0]
    def u32(self): return struct.unpack("<I", self.take(4))[0]
    def u64(self): return struct.unpack("<Q", self.take(8))[0]

    def str(self):
        n = self.u32()
        if n > 1024:
            raise ValueError("bad string")
        return self.take(n).decode("utf-8")

    def end(self): return self.o == len(self.b)


# ---------------- slots and templates ----------------

@dataclass
class Slot:
    key: Optional[str] = None
    bind: Optional[str] = None
    one_of: Optional[tuple] = None
    derive: Optional[Callable[[dict], list]] = None
    check: Optional[Callable[[str, dict], Optional[str]]] = None
    s: bool = False
    w: bool = False


def K(key, s=False, w=False) -> Slot:
    return Slot(key=key, s=s, w=w)


@dataclass
class Tpl:
    label: str
    program: str
    accounts: list
    data: Callable[[bytes, dict], Optional[str]]
    optional: bool = False
    # v0.2 variable trailing accounts: tail(binds) -> {"pairs": [(a, t)...], "memo": bool} or {"free": (min, max, forbid)}
    tail: Optional[Callable[[dict], dict]] = None


def _match_tail(spec: dict, tail: list, flags: list) -> Optional[str]:
    rest = list(tail)
    if spec.get("free"):
        lo, hi, forbid = spec["free"]
        if not lo <= len(rest) <= hi:
            return f"harvest source count {len(rest)} not in {lo}..{hi}"
        for a in rest:
            if a in forbid:
                return f"account {a} not allowed as a harvest source"
            flags.append((a, False, True))
        return None
    if spec.get("memo") and rest and rest[-1] == MEMO_PROGRAM_ID:
        flags.append((MEMO_PROGRAM_ID, False, False))
        rest = rest[:-1]
    want = list(dict.fromkeys(tuple(x) for x in spec.get("pairs", [])))
    if len(rest) != 2 * len(want):
        return f"trailing account count {len(rest)} != {2 * len(want)} (owed pairs)"
    left = set(want)
    for i in range(0, len(rest), 2):
        k = (rest[i], rest[i + 1])
        if k not in left:
            return f"trailing accounts {i}..{i + 1} are not an expected owed pair"
        left.discard(k)
        flags += [(rest[i], False, False), (rest[i + 1], False, True)]
    return None


def _exact(want: bytes):
    return lambda d, b: None if bytes(d) == want else f"data {bytes(d).hex()} != {want.hex()}"


@dataclass
class MatchReport:
    matched: list = field(default_factory=list)
    binds: dict = field(default_factory=dict)
    signers: list = field(default_factory=list)


def resolve_keys(tx: VersionedTransaction, lookup_tables: Optional[dict] = None):
    msg = tx.message
    st = [str(k) for k in msg.account_keys]
    h = msg.header
    n = len(st)
    ns, nro_s, nro_u = h.num_required_signatures, h.num_readonly_signed_accounts, h.num_readonly_unsigned_accounts
    signer = [i < ns for i in range(n)]
    writable = [(i < ns - nro_s) if i < ns else (i < n - nro_u) for i in range(n)]
    wl, rl = [], []
    for l in (getattr(msg, "address_table_lookups", None) or []):
        t = (lookup_tables or {}).get(str(l.account_key))
        if t is None:
            raise PolicyError(f"lookup table {l.account_key} contents not provided; refused")
        for i in bytes(l.writable_indexes):
            wl.append(t[i])
        for i in bytes(l.readonly_indexes):
            rl.append(t[i])
    keys = st + wl + rl
    if len(set(keys)) != len(keys):
        raise PolicyError("duplicate account keys in message")
    return keys, signer + [False] * (len(wl) + len(rl)), writable + [True] * len(wl) + [False] * len(rl), n


def _try(tp: Tpl, program: str, accts: list, data: bytes, binds: dict, flags: Optional[list] = None) -> Optional[str]:
    flags = [] if flags is None else flags
    if program != tp.program:
        return f"program {program} != {tp.program}"
    if (len(accts) < len(tp.accounts)) if tp.tail else (len(accts) != len(tp.accounts)):
        return f"account count {len(accts)} != {len(tp.accounts)}"
    local = dict(binds)
    try:
        for j, (sl, a) in enumerate(zip(tp.accounts, accts)):
            if sl.key is not None:
                if a != sl.key:
                    return f"account {j} {a} != {sl.key}"
                continue
            if sl.one_of and a not in sl.one_of:
                return f"account {j} {a} not in allowed set"
            if sl.derive and a not in sl.derive(local):
                return f"account {j} {a} is not the derived address"
            if sl.check:
                c = sl.check(a, local)
                if c:
                    return f"account {j}: {c}"
            if local.get(sl.bind) not in (None, a):
                return f"account {j} inconsistent with {sl.bind}"
            local[sl.bind] = a
        why = _match_tail(tp.tail(local), accts[len(tp.accounts):], flags) if tp.tail else None
        why = why or tp.data(bytes(data), local)
    except Exception as e:  # noqa: BLE001 - any failure is a refusal
        return f"check failed: {e}"
    if why:
        return why
    binds.update(local)
    return None


def match_templates(tx: VersionedTransaction, tpls: list, lookup_tables: Optional[dict] = None) -> MatchReport:
    keys, signer, writable, n_static = resolve_keys(tx, lookup_tables)
    binds: dict = {}
    exp_s, exp_w, used, matched = set(), set(), set(), []
    t = 0
    for i, ix in enumerate(tx.message.instructions):
        if ix.program_id_index >= n_static:
            raise PolicyError("program id loaded from a lookup table; refused")
        program = keys[ix.program_id_index]
        idx = bytes(ix.accounts)
        if any(k >= len(keys) for k in idx):
            raise PolicyError("account index out of range")
        accts = [keys[k] for k in idx]
        reasons, ok = [], False
        while t < len(tpls):
            tp = tpls[t]
            flags: list = []
            why = _try(tp, program, accts, bytes(ix.data), binds, flags)
            if why is None:
                for sl, a in zip(tp.accounts, accts):
                    if sl.s:
                        exp_s.add(a)
                    if sl.w:
                        exp_w.add(a)
                    used.add(a)
                for a, fs, fw in flags:
                    if fs:
                        exp_s.add(a)
                    if fw:
                        exp_w.add(a)
                    used.add(a)
                used.add(program)
                matched.append(tp.label)
                t += 1
                ok = True
                break
            reasons.append(f"{tp.label}: {why}")
            if not tp.optional:
                break
            t += 1
        if not ok:
            raise PolicyError(f"instruction #{i} (program {program}) not allowed here: {' | '.join(reasons) or 'no more instructions expected'}")
    for tp in tpls[t:]:
        if not tp.optional:
            raise PolicyError(f"required instruction missing: {tp.label}")
    exp_s.add(keys[0])  # the fee payer is always a writable signer at message level
    exp_w.add(keys[0])
    for i, k in enumerate(keys):
        if k not in used:
            raise PolicyError(f"unreferenced account in message: {k}")
        if signer[i] != (k in exp_s):
            raise PolicyError(f"signer flag mismatch for {k}")
        if writable[i] != (k in exp_w):
            raise PolicyError(f"writable flag mismatch for {k}")
    return MatchReport(matched, binds, [k for i, k in enumerate(keys) if signer[i]])


# ---------------- templates ----------------

def _cu_limit() -> Tpl:
    return Tpl("ComputeBudget.SetComputeUnitLimit", COMPUTE_BUDGET_PROGRAM_ID, [], optional=True,
               data=lambda d, b: None if len(d) == 5 and d[0] == 2 and struct.unpack("<I", d[1:5])[0] <= MAX_CU_LIMIT else "bad SetComputeUnitLimit")


def _cu_price(price: Optional[int]) -> Tpl:
    def f(d, b):
        ok = price is not None and 0 < price <= MAX_CU_PRICE and d == bytes([3]) + struct.pack("<Q", price)
        return None if ok else "compute unit price not requested by caller or differs"
    return Tpl("ComputeBudget.SetComputeUnitPrice", COMPUTE_BUDGET_PROGRAM_ID, [], optional=True, data=f)


def register_tpl(program_id, payer, integrator, name=None, web=None, img=None, optional=False) -> Tpl:
    d = derive_integrator_pdas(program_id, integrator)
    signs = payer == integrator
    return Tpl("plinth_split.register", program_id, [
        K(payer, True, True), K(integrator, signs, False), K(d.admin, False, True), K(d.vault), K(d.state, False, True),
        K(d.platform_config, False, True), K(CPSWAP_CONFIG), K(SYSTEM_PROGRAM_ID), K(LAUNCHLAB_PROGRAM_ID),
    ], _exact(register_data(signs, name, web, img)), optional)


def _ata_idem(label, payer, owner, mint, token_program: Slot, optional=False) -> Tpl:
    bn = f"ata:{label}"
    if token_program.key is not None:
        tp = token_program
        der = lambda b: [ata(owner, mint, token_program.key)]  # noqa: E731
    else:
        tp = Slot(bind=token_program.bind, one_of=token_program.one_of,
                  check=lambda a, b: None if ata(owner, mint, a) == b.get(bn) else "token program does not match the ATA")
        der = lambda b: [ata(owner, mint, b[token_program.bind])] if b.get(token_program.bind) else [ata(owner, mint, p) for p in TOKEN_PROGS]  # noqa: E731
    return Tpl(label, ATA_PROGRAM_ID, [K(payer, True, True), Slot(bind=bn, w=True, derive=der), K(owner), K(mint), K(SYSTEM_PROGRAM_ID), tp],
               _exact(b"\x01"), optional)


DEFAULT_SUPPLY = 1_000_000_000_000_000
DEFAULT_SELL = 793_100_000_000_000
DEFAULT_FUND = {WSOL_MINT: 85_000_000_000, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": 12_500_000_000,
                "USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB": 12_500_000_000}


def launch_templates(s: dict, purpose: str, notes: list) -> list:
    """s keys: program_id, payer, creator, integrator, base_mint, quote_mint, global_config?, name, symbol, uri,
    curve?, vesting?, creator_fee_on?, initial_buy? {amountIn, slippageBps}, platform_meta_name?, compute_unit_price?"""
    pd = derive_integrator_pdas(s["program_id"], s["integrator"])
    cu = int(s["compute_unit_price"]) if s.get("compute_unit_price") is not None else None
    reg = register_tpl(s["program_id"], s["payer"], s["integrator"], name=s.get("platform_meta_name"), optional=(purpose == "launch"))
    if purpose == "register":
        return [_cu_limit(), _cu_price(cu), reg]
    q, base, payer = s["quote_mint"], s["base_mint"], s["payer"]
    gc = s.get("global_config") or ll.global_config(q)
    pool = ll.pool(base, q)
    qtp = Slot(bind="quoteTokenProgram", one_of=TOKEN_PROGS)
    curve, vest = s.get("curve") or {}, s.get("vesting") or {}

    def init_data(d, b):
        r = _Reader(d)
        if r.take(8) != DISC_INIT_V2: return "not initialize_v2"
        if r.u8() != 6: return "decimals != 6"
        if r.str() != s["name"]: return "name differs from input"
        if r.str() != s["symbol"]: return "symbol differs from input"
        if r.str() != s["uri"]: return "uri differs from input"
        if r.u8() != 0: return "curve kind != constant"
        got = {"supply": r.u64(), "totalSellA": r.u64(), "totalFundRaisingB": r.u64()}
        dflt = {"supply": DEFAULT_SUPPLY, "totalSellA": DEFAULT_SELL, "totalFundRaisingB": DEFAULT_FUND.get(q)}
        for k in ("supply", "totalSellA", "totalFundRaisingB"):
            if curve.get(k) is not None:
                if int(curve[k]) != got[k]: return f"curve.{k} differs from input"
            elif dflt[k] is not None:
                if dflt[k] != got[k]: return f"curve.{k} {got[k]} differs from default {dflt[k]}; pass it explicitly"
            else:
                notes.append(f"curve.{k} {got[k]} chosen by API (no default for this quote)")
        if r.u8() != (0 if curve.get("migrateType", "cpmm") == "amm" else 1): return "migrateType differs"
        v = [r.u64(), r.u64(), r.u64()]
        if v != [int(vest.get(k) or 0) for k in ("totalLockedAmount", "cliffPeriod", "unlockPeriod")]: return "vesting differs from input"
        if r.u8() != (1 if s.get("creator_fee_on") == "both" else 0): return "creatorFeeOn differs"
        return None if r.end() else "trailing data"

    out = [_cu_limit(), _cu_price(cu), reg, Tpl("LaunchLab.initialize_v2", LAUNCHLAB_PROGRAM_ID, [
        K(payer, True, True), K(s["creator"]), K(gc), K(pd.platform_config), K(ll.authority()), K(pool, False, True),
        K(base, True, True), K(q), K(ll.pool_vault(pool, base), False, True), K(ll.pool_vault(pool, q), False, True),
        K(ll.metadata(base), False, True), K(TOKEN_PROGRAM_ID), qtp, K(METADATA_PROGRAM_ID), K(SYSTEM_PROGRAM_ID),
        K(RENT_SYSVAR), K(ll.event_authority()), K(LAUNCHLAB_PROGRAM_ID)], init_data)]
    ib = s.get("initial_buy")
    if ib:
        amount_in = int(ib["amountIn"])
        is_sol = q == WSOL_MINT
        wsol = ata(payer, WSOL_MINT)
        out.append(_ata_idem("ATA.create_idempotent(buyer base)", payer, payer, base, K(TOKEN_PROGRAM_ID)))
        if is_sol:
            out += [
                _ata_idem("ATA.create_idempotent(buyer WSOL)", payer, payer, WSOL_MINT, K(TOKEN_PROGRAM_ID)),
                Tpl("System.Transfer(payer -> own WSOL ATA, initialBuy)", SYSTEM_PROGRAM_ID, [K(payer, True, True), K(wsol, False, True)],
                    _exact(struct.pack("<IQ", 2, amount_in))),
                Tpl("Token.SyncNative(own WSOL ATA)", TOKEN_PROGRAM_ID, [K(wsol, False, True)], _exact(bytes([17]))),
            ]

        def buy_data(d, b):
            r = _Reader(d)
            if r.take(8) != DISC_BUY: return "not buy_exact_in"
            if r.u64() != amount_in: return "amountIn differs from input"
            mo = r.u64()
            if mo == 0: return "minOut is 0"
            notes.append(f"initial buy minOut {mo}")
            if r.u64() != 0: return "share fee rate must be 0"
            return None if r.end() else "trailing data"

        out.append(Tpl("LaunchLab.buy_exact_in", LAUNCHLAB_PROGRAM_ID, [
            K(payer, True, True), K(ll.authority()), K(gc), K(pd.platform_config), K(pool, False, True),
            K(ata(payer, base), False, True), Slot(bind="userQuote", w=True, derive=lambda b: [ata(payer, q, b["quoteTokenProgram"])]),
            K(ll.pool_vault(pool, base), False, True), K(ll.pool_vault(pool, q), False, True), K(base), K(q), K(TOKEN_PROGRAM_ID), qtp,
            K(ll.event_authority()), K(LAUNCHLAB_PROGRAM_ID), K(SYSTEM_PROGRAM_ID),
            K(ll.platform_fee_vault(pd.platform_config, q), False, True), K(ll.creator_fee_vault(s["creator"], q), False, True)], buy_data))
        if is_sol:
            out.append(Tpl("Token.CloseAccount(own WSOL ATA -> payer)", TOKEN_PROGRAM_ID,
                           [K(wsol, False, True), K(payer, True, True), K(payer, True, True)], _exact(bytes([9]))))
    return out


def register_templates(program_id, payer, integrator, name=None, web=None, img=None) -> list:
    return [register_tpl(program_id, payer, integrator, name, web, img)]


def claim_curve_templates(program_id, treasury, payer, integrator, quote_mint, compute_unit_price=None) -> list:
    d = derive_integrator_pdas(program_id, integrator)
    qtp = Slot(bind="quoteTokenProgram", one_of=TOKEN_PROGS)

    def der(owner):
        return lambda b: [ata(owner, quote_mint, b["quoteTokenProgram"])] if b.get("quoteTokenProgram") else [ata(owner, quote_mint, p) for p in TOKEN_PROGS]
    cu = int(compute_unit_price) if compute_unit_price is not None else None
    pre = [_ata_idem(f"ATA.create_idempotent(claim {n})", payer, o, quote_mint, qtp, True)
           for n, o in (("vault", d.vault), ("integrator", integrator), ("treasury", treasury))]
    def tail(b):
        tp = b["quoteTokenProgram"]
        return {"pairs": [owed_pair(program_id, integrator, quote_mint, tp), owed_pair(program_id, treasury, quote_mint, tp)], "memo": True}
    return [_cu_limit(), _cu_price(cu), *pre, Tpl("plinth_split.claim_curve", program_id, [
        K(payer, True, True), K(integrator), K(d.vault, False, True), K(d.platform_config), K(ll.platform_fee_vault_auth()),
        K(ll.platform_fee_vault(d.platform_config, quote_mint), False, True), Slot(bind="vaultQuoteAta", w=True, derive=der(d.vault)),
        K(quote_mint), qtp, Slot(bind="integratorQuoteAta", w=True, derive=der(integrator)), K(treasury),
        Slot(bind="plinthQuoteAta", w=True, derive=der(treasury)), K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID), K(LAUNCHLAB_PROGRAM_ID),
    ], _exact(b"\x01"), tail=tail), _memo_ix()]


def claim_lp_templates(program_id, treasury, payer, integrator, compute_unit_price=None) -> list:
    d = derive_integrator_pdas(program_id, integrator)
    cu = int(compute_unit_price) if compute_unit_price is not None else None

    def prog_of(b, i):
        return next((p for p in TOKEN_PROGS if ata(d.vault, b[f"mint{i}"], p) == b[f"vault{i}"]), None)

    def mint_slot(i):
        return Slot(bind=f"mint{i}", check=lambda a, b: None if any(ata(d.vault, a, p) == b[f"vault{i}"] for p in TOKEN_PROGS)
                    else f"vault_token_{i} is not the vault's ATA of this mint")

    def recv(name, owner, i):
        def der(b):
            p = prog_of(b, i)
            return [ata(owner(b), b[f"mint{i}"], p)] if p else []
        return Slot(bind=name, w=True, derive=der)

    W = lambda n: Slot(bind=n, w=True)  # noqa: E731

    def tail(b):
        p0, p1 = prog_of(b, "0"), prog_of(b, "1")
        if not p0 or not p1:
            raise ValueError("token program of mint not determined")
        pairs = []
        for w in (b["creator"], integrator, treasury):
            pairs += [owed_pair(program_id, w, b["mint0"], p0), owed_pair(program_id, w, b["mint1"], p1)]
        return {"pairs": pairs}
    return [_cu_limit(), _cu_price(cu), Tpl("plinth_split.claim_lp", program_id, [
        K(payer, True, True), K(integrator), K(d.vault, False, True), Slot(bind="launchlabPool"), Slot(bind="creator"),
        K(LOCK_AUTHORITY), W("feeNftAccount"), W("lockedLiquidity"), K(CPMM_PROGRAM_ID), K(CPMM_AUTHORITY), W("cpmmPool"), W("lpMint"),
        W("vault0"), W("vault1"), W("token0Vault"), W("token1Vault"), mint_slot("0"), mint_slot("1"),
        Slot(bind="lockedLpVault", w=True, derive=lambda b: [ata(LOCK_AUTHORITY, b["lpMint"])]),
        K(TOKEN_PROGRAM_ID), K(TOKEN_2022_PROGRAM_ID), K(MEMO_PROGRAM_ID), K(LOCK_CPMM_PROGRAM_ID),
        recv("creator0", lambda b: b["creator"], "0"), recv("creator1", lambda b: b["creator"], "1"),
        recv("integrator0", lambda b: integrator, "0"), recv("integrator1", lambda b: integrator, "1"), K(treasury),
        recv("plinth0", lambda b: treasury, "0"), recv("plinth1", lambda b: treasury, "1"), K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID),
    ], _exact(b"\x02"), tail=tail), Tpl("Memo(plinth)", MEMO_PROGRAM_ID, [], _exact(b"plinth"), optional=True)]


# ---------------- v0.2: owed pairs, claim_withheld (3), withdraw_owed (4), ALT create ----------------
from .constants import ALT_PROGRAM_ID  # noqa: E402

MAX_ALT_ADDRESSES = 28


def owed_authority(program_id: str, recipient: str, mint: str) -> str:
    return _pda([b"owed", _b(recipient), _b(mint)], program_id)


def owed_pair(program_id: str, recipient: str, mint: str, token_program: str) -> tuple:
    if not token_program:
        raise ValueError("token program unknown for owed pair")
    a = owed_authority(program_id, recipient, mint)
    return (a, ata(a, mint, token_program))


def _memo_ix() -> Tpl:
    return Tpl("Memo(plinth)", MEMO_PROGRAM_ID, [], _exact(b"plinth"), optional=True)


def claim_withheld_templates(program_id, treasury, payer, integrator, mint, quote_mint=None, creator=None, compute_unit_price=None) -> list:
    d = derive_integrator_pdas(program_id, integrator)
    T22 = TOKEN_2022_PROGRAM_ID
    cu = int(compute_unit_price) if compute_unit_price is not None else None
    forbid = {payer, program_id, d.vault, integrator, treasury, SYSTEM_PROGRAM_ID, T22, TOKEN_PROGRAM_ID, MEMO_PROGRAM_ID}
    harvest = Tpl("Token2022.HarvestWithheldTokensToMint", T22, [K(mint, False, True)], _exact(bytes([26, 4])), optional=True,
                  tail=lambda b: {"free": (1, 20, forbid)})
    cr = lambda b: creator or b["creator"]  # noqa: E731
    main = Tpl("plinth_split.claim_withheld", program_id, [
        K(payer, True, True), K(integrator), K(d.vault),
        K(ll.pool(mint, quote_mint)) if quote_mint else Slot(bind="launchlabPool"),
        K(creator) if creator else Slot(bind="creator"),
        K(mint, False, True), K(ata(d.vault, mint, T22), False, True), K(T22),
        Slot(bind="creatorAta", w=True, derive=lambda b: [ata(cr(b), mint, T22)]),
        K(ata(integrator, mint, T22), False, True), K(treasury), K(ata(treasury, mint, T22), False, True),
        K(SYSTEM_PROGRAM_ID), K(ATA_PROGRAM_ID),
    ], _exact(b"\x03"), tail=lambda b: {"pairs": [owed_pair(program_id, w, mint, T22) for w in (cr(b), integrator, treasury)], "memo": True})
    return [_cu_limit(), _cu_price(cu), harvest, main, _memo_ix()]


def withdraw_owed_templates(program_id, recipient, mint, token_program=None, destination=None, compute_unit_price=None) -> list:
    cu = int(compute_unit_price) if compute_unit_price is not None else None
    oa = owed_authority(program_id, recipient, mint)
    progs = lambda b: [b["tokenProgram"]] if b.get("tokenProgram") else ([token_program] if token_program else list(TOKEN_PROGS))  # noqa: E731
    tp_idem = K(token_program) if token_program else Slot(bind="tokenProgram", one_of=TOKEN_PROGS)
    tp = K(token_program) if token_program else Slot(bind="tokenProgram", one_of=TOKEN_PROGS,
                                                     check=lambda a, b: None if ata(oa, mint, a) == b.get("owedAta") else "token program does not match the owed account")
    dst = K(destination, False, True) if destination else Slot(bind="destination", w=True, derive=lambda b: [ata(recipient, mint, p) for p in progs(b)])
    return [
        _cu_price(cu),
        _ata_idem("ATA.create_idempotent(recipient own)", recipient, recipient, mint, tp_idem, True),
        Tpl("plinth_split.withdraw_owed", program_id, [
            K(recipient, True, False), K(mint), K(oa), Slot(bind="owedAta", w=True, derive=lambda b: [ata(oa, mint, p) for p in progs(b)]), dst, tp,
        ], _exact(b"\x04"), tail=lambda b: {"memo": True}),
        _memo_ix(),
    ]


def alt_create_templates(payer: str, created: dict, compute_unit_price=None) -> list:
    cu = int(compute_unit_price) if compute_unit_price is not None else None

    def create_data(d, b):
        if len(d) != 13 or struct.unpack("<I", d[:4])[0] != 0:
            return "not CreateLookupTable"
        slot, bump = struct.unpack("<Q", d[4:12])[0], d[12]
        addr, b2 = Pubkey.find_program_address([_b(payer), struct.pack("<Q", slot)], Pubkey.from_string(ALT_PROGRAM_ID))
        return None if str(addr) == b["lookupTable"] and b2 == bump else "lookup table address is not PDA(payer, recentSlot)"

    def extend_data(d, b):
        if len(d) < 12 or struct.unpack("<I", d[:4])[0] != 2:
            return "not ExtendLookupTable"
        n = struct.unpack("<Q", d[4:12])[0]
        if not 1 <= n <= MAX_ALT_ADDRESSES or len(d) != 12 + 32 * n:
            return f"extend count {n} not in 1..{MAX_ALT_ADDRESSES}"
        lst = [str(Pubkey.from_bytes(d[12 + 32 * i: 44 + 32 * i])) for i in range(n)]
        if len(set(lst)) != n:
            return "duplicate addresses in extend"
        created[b["lookupTable"]] = lst
        return None

    accts = [Slot(bind="lookupTable", w=True), K(payer, True, False), K(payer, True, True), K(SYSTEM_PROGRAM_ID)]
    return [_cu_price(cu), Tpl("AddressLookupTable.create(authority = payer)", ALT_PROGRAM_ID, accts, create_data),
            Tpl("AddressLookupTable.extend", ALT_PROGRAM_ID, list(accts), extend_data)]
