"""plinth_launch tests. The API side is the same independent fake API as the TS tests
(build/sdk/ts/test/fake_api.mjs, real builder shapes + malicious modes), run via node."""
import base64
import json
import subprocess
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.signature import Signature
from solders.transaction import VersionedTransaction

import plinth_launch
from plinth_launch import (
    PlinthApiError, PlinthClient, TxVerificationError, derive_integrator_pdas, is_valid_address, send_signed, sign_tx, split_amount,
)

HERE = Path(__file__).parent
TS_TEST = HERE.parent.parent / "ts" / "test"
VEC = json.loads((HERE / "vectors_from_ts.json").read_text())
SOL = "So11111111111111111111111111111111111111112"
# v1.0: expected addresses come from the program IDL (independent of the package constants under test).
_IDL = json.loads((HERE.parent.parent.parent / "program" / "IDL_PLINTH_SPLIT.json").read_text(encoding="utf-8"))
PROG = _IDL["program_id"]
TREASURY = _IDL["constants"]["PLINTH_TREASURY"]


def addr():
    return str(Keypair().pubkey())


@contextmanager
def fake_api(mode="good"):
    p = subprocess.Popen(["node", str(TS_TEST / "fake_api_cli.mjs"), mode], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        line = p.stdout.readline().strip()
        assert line.startswith("URL "), line
        yield PlinthClient(base_url=line[4:])
    finally:
        p.stdin.close()
        p.wait(timeout=10)


@contextmanager
def fake_rpc(fail_first=False, api=None, visible_after=0, log=None, confirm_delay=0.0):
    sent, state = [], {"n": 0, "acct": 0}
    log = log if log is not None else []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            log.append((body["method"], body["params"]))
            if body["method"] == "getLatestBlockhash":  # v1.0.1: fresh blockhash per later tx
                state["n"] += 0
                res = {"context": {"slot": 1}, "value": {"blockhash": str(Keypair.from_seed(bytes([90 + len(log) % 50]) * 32).pubkey()),
                                                          "lastValidBlockHeight": 7000}}
            elif body["method"] == "getBlockHeight":
                res = 6000
            elif body["method"] == "getAccountInfo" and (api is None or "commitment" in body["params"][1]):  # v1.0.1: created-account visibility poll
                state["acct"] += 1
                res = {"value": {"lamports": 1, "owner": "x", "data": ["", "base64"]} if state["acct"] > visible_after else None}
            elif body["method"] == "getAccountInfo":  # address lookup tables, served from the fake API's table store
                import httpx
                alts = httpx.get(api.base_url + "/test/alts").json()
                addrs = alts.get(body["params"][0])
                res = {"value": None} if addrs is None else {"value": {"owner": "AddressLookupTab1e1111111111111111111111111", "data": [
                    base64.b64encode(bytes(56) + b"".join(bytes(Pubkey.from_string(a)) for a in addrs)).decode(), "base64"]}}
            elif body["method"] == "sendTransaction":
                sent.append(body["params"][0])
                state["n"] += 1
                res = f"SIG{state['n']}"
            else:  # getSignatureStatuses
                if confirm_delay:
                    import time as _t
                    _t.sleep(confirm_delay)
                err = {"InstructionError": [0, {"Custom": 1}]} if fail_first else None
                res = {"value": [{"confirmationStatus": "confirmed", "err": err}]}
            out = json.dumps({"jsonrpc": "2.0", "id": 1, "result": res}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

    srv = HTTPServer(("127.0.0.1", 0), H)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        yield f"http://127.0.0.1:{srv.server_address[1]}", sent
    finally:
        srv.shutdown()


def test_deployment_constants_fixed():
    assert plinth_launch.PLINTH_SPLIT_PROGRAM_ID == PROG and plinth_launch.PLINTH_TREASURY == TREASURY
    c = PlinthClient()
    assert (c.program_id, c.treasury) == (PROG, TREASURY)


def test_default_base_url_is_hosted_api_and_local_override():
    assert plinth_launch.DEFAULT_BASE_URL == "https://plinth-launch.atlas-edge.workers.dev/api"
    assert plinth_launch.LOCAL_BASE_URL == "http://127.0.0.1:8787"
    assert PlinthClient().base_url == "https://plinth-launch.atlas-edge.workers.dev/api"
    assert PlinthClient(base_url=plinth_launch.LOCAL_BASE_URL + "/").base_url == "http://127.0.0.1:8787"


def test_cross_language_pdas_and_split():
    assert VEC["programId"] == PROG
    for row in VEC["pdas"]:
        p = derive_integrator_pdas(PROG, row["integrator"])
        assert (p.admin, p.vault, p.state, p.platform_config) == (row["admin"], row["vault"], row["state"], row["platformConfig"])
    for x, i, pl in VEC["splits"]:
        assert split_amount(int(x)) == (int(i), int(pl))


def test_address_validation():
    assert is_valid_address(SOL)
    assert not is_valid_address("11111111111111111111111111111111")
    assert not is_valid_address("0OIl" + "1" * 40)
    assert not is_valid_address(None)
    assert not is_valid_address(SOL + " ")


def test_launch_split_with_sol_buy_exact_match_sign_send():
    wallet = Keypair()
    with fake_api() as c, fake_rpc() as (rpc, sent):
        prep = c.prepare_launch(creator=str(wallet.pubkey()), name="Cat", symbol="CAT", uri="https://x/c.json",
                                quote_mint=SOL, integrator=addr(), initial_buy=1_000_000, slippage_bps=100)
        assert len(prep.txs) == 2
        assert prep.policy[0].matched == ["plinth_split.register"]
        assert prep.policy[1].matched[0] == "LaunchLab.initialize_v2" and prep.policy[1].matched[-1] == "Token.CloseAccount(own WSOL ATA -> payer)"
        signed = sign_tx(prep.tx, wallet, [prep.mint_keypair])
        assert signed.verify_with_results() == [True, True]
        sig, mint = c.launch(wallet, rpc, name="Cat", symbol="CAT", uri="https://x/c.json", quote_mint=SOL, integrator=addr(),
                             initial_buy=1_000_000, slippage_bps=100)
        assert sig == "SIG2" and len(sent) == 2 and is_valid_address(mint)


def test_split_launch_stops_when_register_fails():
    with fake_api("split") as c, fake_rpc(fail_first=True) as (rpc, sent):
        with pytest.raises(RuntimeError, match=r"register\) failed.*not sent"):
            c.launch(Keypair(), rpc, name="S", symbol="S", uri="https://x/s.json", integrator=addr())
        assert len(sent) == 1


@pytest.mark.parametrize("mode,pat", [
    ("wrong_payer", "fee payer"), ("foreign_program", "allowlist|not allowed"), ("redirect_config", "not allowed"),
    ("extra_signer", "unexpected required signer|not allowed"), ("lying_signers", "signers list differs"),
    ("assign", "not allowed"), ("approve", "not allowed"), ("set_authority", "not allowed"), ("transfer_out", "not allowed"),
    ("foreign_creator", "not allowed"), ("close_to_attacker", "not allowed"), ("cu_unrequested", "not allowed"),
    ("buy_amount", "not allowed"), ("curve_tamper", "not allowed"),
])
def test_malicious_launch_refused(mode, pat):
    with fake_api(mode) as c:
        with pytest.raises(TxVerificationError, match=pat):
            c.prepare_launch(creator=addr(), name="A", symbol="A", uri="https://x/a.json", quote_mint=SOL, integrator=addr(), initial_buy=5000)


@pytest.mark.parametrize("mode", ["assign", "approve", "transfer_out", "foreign_program"])
def test_malicious_register_and_claims_refused(mode):
    with fake_api(mode) as c, fake_rpc(api=c) as (rpc, _s):
        p, i = addr(), addr()
        with pytest.raises(TxVerificationError):
            c.prepare_register(payer=p, integrator=i)
        with pytest.raises(TxVerificationError):
            c.prepare_claim(payer=p, integrator=i, kind="curve", quote_mint=SOL)
        with pytest.raises(TxVerificationError):
            c.prepare_claim(payer=p, integrator=i, kind="lp", pool=addr(), rpc_url=rpc)


def test_redirected_claim_recipient_refused():
    with fake_api("redirect_config") as c, fake_rpc(api=c) as (rpc, _s):
        with pytest.raises(TxVerificationError, match="derived address"):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="curve", quote_mint=SOL)
        with pytest.raises(TxVerificationError, match="derived address"):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="lp", pool=addr(), rpc_url=rpc)


def test_unset_deployment_refuses():
    with fake_api() as good:
        for kw in ({"program_id": None}, {"treasury": None}):
            c = PlinthClient(base_url=good.base_url, **kw)
            with pytest.raises(TxVerificationError, match="not set"):
                c.prepare_launch(creator=addr(), name="A", symbol="A", uri="https://x/a.json")
            with pytest.raises(TxVerificationError, match="not set"):
                c.prepare_claim(payer=addr(), integrator=addr(), kind="curve", quote_mint=SOL)
            with pytest.raises(TxVerificationError, match="not set"):
                c.launch(Keypair(), "http://127.0.0.1:1", name="A", symbol="A", uri="https://x/a.json")


def test_register_claims_exact_match_and_lp_memo():
    with fake_api() as c, fake_rpc(api=c) as (rpc, _s):
        p, i = addr(), addr()
        assert c.prepare_register(payer=p, integrator=i).policy[0].matched == ["plinth_split.register"]
        assert c.prepare_claim(payer=p, integrator=i, kind="curve", quote_mint=SOL).policy[0].matched == ["plinth_split.claim_curve"]
        assert c.prepare_claim(payer=p, integrator=i, kind="lp", pool=addr(), rpc_url=rpc).policy[0].matched == ["plinth_split.claim_lp", "Memo(plinth)"]
        # without trusted table contents (no rpc_url / lookup_tables) the lp claim is refused
        with pytest.raises(TxVerificationError, match="contents not provided"):
            c.prepare_claim(payer=p, integrator=i, kind="lp", pool=addr())


def test_quotes_with_risk_fields_and_integrator_status():
    with fake_api() as c:
        q = c.quotes()
        assert len(q) == 3 and all("launchable" in x for x in q[:2])
        assert c.quotes("so111")[0]["decimals"] == 9
        i = addr()
        assert c.integrator(i)["integrator"] == i


def test_spoofed_status_refused():
    with fake_api("spoof_status") as c:
        with pytest.raises(TxVerificationError, match="differs from locally derived"):
            c.integrator(addr())


def test_payer_differs_from_creator():
    with fake_api() as c:
        creator, payer = addr(), addr()
        assert c.prepare_launch(creator=creator, payer=payer, name="A", symbol="A", uri="https://x/a.json").report.fee_payer == payer


def test_validation_before_http_and_errors():
    c = PlinthClient(base_url="http://127.0.0.1:1")
    with pytest.raises(ValueError):
        c.build_register(payer="bad", integrator=SOL)
    with pytest.raises(ValueError):
        c.build_claim(payer=SOL, integrator=SOL, kind="x", quote_mint=SOL)
    with pytest.raises(ValueError):
        c.build_launch(creator=SOL, base_mint=SOL, name="x" * 33, symbol="A", uri="u")
    with pytest.raises(ValueError):
        c.build_launch(creator=SOL, base_mint=SOL, name="A", symbol="A", uri="u", evil=1)
    with fake_api() as good:
        bad = PlinthClient(base_url=good.base_url + "/nope")
        with pytest.raises(PlinthApiError) as e:
            bad.quotes()
        assert e.value.status == 404


def test_missing_mint_signature_and_wrong_signer_refused():
    with fake_api() as c:
        wallet = Keypair()
        prep = c.prepare_launch(creator=str(wallet.pubkey()), name="A", symbol="A", uri="https://x/a.json", quote_mint=SOL)
        with pytest.raises(ValueError, match="missing signature"):
            send_signed(sign_tx(prep.tx, wallet), "http://127.0.0.1:1")
        with pytest.raises(ValueError, match="fee payer"):
            sign_tx(prep.tx, Keypair())


# ---------------- v0.2 ----------------
WITHHELD_CREATOR = str(Keypair.from_seed(bytes([21] * 32)).pubkey())
ATTACKER = str(Keypair.from_seed(bytes([13] * 32)).pubkey())


def test_v02_claim_withheld_and_withdraw_owed_pass_and_send():
    with fake_api() as c, fake_rpc(api=c) as (rpc, sent):
        p = c.prepare_claim(payer=addr(), integrator=addr(), kind="withheld", mint=addr(), quote_mint=SOL, creator=WITHHELD_CREATOR)
        assert p.policy[0].matched == ["ComputeBudget.SetComputeUnitLimit", "Token2022.HarvestWithheldTokensToMint", "plinth_split.claim_withheld"]
        c.prepare_claim(payer=addr(), integrator=addr(), kind="withheld", mint=addr())
        kp = Keypair()
        w = c.prepare_withdraw_owed(recipient=str(kp.pubkey()), mint=addr())
        assert w.policy[0].matched == ["plinth_split.withdraw_owed"]
        c.claim_withheld(kp, rpc, integrator=addr(), mint=addr())
        c.withdraw_owed(kp, rpc, mint=addr())
        assert len(sent) == 2


def test_v02_direct_curve_single_pair_and_lp_alt_two_tx():
    with fake_api() as c:
        assert c.prepare_claim(payer=addr(), integrator=TREASURY, kind="curve", quote_mint=SOL).policy[0].matched == ["plinth_split.claim_curve"]
    with fake_api("lp_alt2") as c, fake_rpc(api=c) as (rpc, sent):
        p = c.prepare_claim(payer=addr(), integrator=addr(), kind="lp", pool=addr())
        assert len(p.txs) == 2 and p.policy[0].matched == ["AddressLookupTable.create(authority = payer)", "AddressLookupTable.extend"]
        c.claim(Keypair(), rpc, integrator=addr(), kind="lp", pool=addr())
        assert len(sent) == 2


@pytest.mark.parametrize("mode,pat", [
    ("owed_redirect", "owed pair|derived address|not allowed"), ("harvest_payer", "harvest source|not allowed"),
    ("creator_ata_redirect", "derived address|not allowed"), ("extra_pair", "trailing account count|not allowed"),
    ("tail_foreign", "trailing|not allowed"), ("assign", "not allowed"), ("approve", "not allowed"), ("transfer_out", "not allowed"),
])
def test_v02_malicious_withheld_refused(mode, pat):
    with fake_api(mode) as c:
        with pytest.raises(TxVerificationError, match=pat):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="withheld", mint=addr())


@pytest.mark.parametrize("mode,pat", [
    ("owed_redirect", "not allowed"), ("dest_redirect", "derived address|not allowed"), ("assign", "not allowed"),
    ("transfer_out", "not allowed"), ("extra_signer", "not allowed|unexpected required signer"), ("wrong_payer", "fee payer"),
])
def test_v02_malicious_withdraw_owed_refused(mode, pat):
    with fake_api(mode) as c:
        with pytest.raises(TxVerificationError, match=pat):
            c.prepare_withdraw_owed(recipient=addr(), mint=addr())


@pytest.mark.parametrize("mode", ["lp_alt2_foreign_auth", "lp_alt2_huge", "alt_lie", "owed_redirect"])
def test_v02_lp_alt_and_owed_redirect_refused(mode):
    with fake_api(mode) as c, fake_rpc(api=c) as (rpc, _s):
        with pytest.raises(TxVerificationError):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="lp", pool=addr(), rpc_url=rpc)


def test_v02_curve_owed_redirect_and_pinned_withheld_refused():
    with fake_api("owed_redirect") as c:
        with pytest.raises(TxVerificationError, match="owed pair"):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="curve", quote_mint=SOL)
    with fake_api() as c:
        with pytest.raises(TxVerificationError, match="not allowed"):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="withheld", mint=addr(), creator=ATTACKER)
        with pytest.raises(TxVerificationError, match="not allowed"):
            c.prepare_claim(payer=addr(), integrator=addr(), kind="withheld", mint=addr(), quote_mint="EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")



# ---- v1.0.1: multi-tx blockhash freshness ----
def test_v101_split_launch_tx2_fresh_blockhash_after_slow_confirm():
    from solders.transaction import VersionedTransaction as VT
    log = []
    wallet = Keypair()
    integ = addr()
    with fake_api("split") as c, fake_rpc(visible_after=1, log=log, confirm_delay=0.3) as (rpc, sent):
        sig, mint = c.launch(wallet, rpc, name="S", symbol="S", uri="https://x/s.json", integrator=integ, _sleep=lambda s_: None)
        assert len(sent) == 2
        t1 = VT.from_bytes(base64.b64decode(sent[0]))
        t2 = VT.from_bytes(base64.b64decode(sent[1]))
        methods = [m for m, _ in log]
        # send tx1 -> confirm (with block-height expiry check) -> poll platform config until visible -> fresh blockhash -> send tx2
        i_conf = methods.index("getSignatureStatuses")
        i_acc = [i for i, m in enumerate(methods) if m == "getAccountInfo"]
        i_bh = methods.index("getLatestBlockhash")
        assert methods[0] == "sendTransaction" and i_conf < i_acc[0] < i_acc[1] < i_bh < len(methods) - 1 and methods[-1] == "sendTransaction"
        assert log[i_acc[0]][1][0] == derive_integrator_pdas(PROG, integ).platform_config
        assert log[i_acc[0]][1][1]["commitment"] == "confirmed" and log[i_bh][1][0]["commitment"] == "confirmed"
        fresh_bh = None
        assert str(t2.message.recent_blockhash) != str(t1.message.recent_blockhash)
        assert t2.verify_with_results() == [True, True]  # wallet + mint signatures over the re-stamped message
        assert str(t2.message.account_keys[1]) == mint and t1.verify_with_results() == [True]


def test_v101_with_fresh_blockhash_only_blockhash_bytes_and_recheck():
    from solders.message import to_bytes_versioned
    from plinth_launch.sign import blockhash_offset, with_fresh_blockhash
    with fake_api("split") as c:
        prep = c.prepare_launch(creator=addr(), name="S", symbol="S", uri="https://x/s.json", integrator=addr())
        bh = str(Keypair().pubkey())
        for i, tx in enumerate(prep.txs):
            f = with_fresh_blockhash(tx, bh)
            a, b, off = bytes(to_bytes_versioned(tx.message)), bytes(to_bytes_versioned(f.message)), blockhash_offset(tx)
            assert len(a) == len(b) and a[:off] == b[:off] and a[off + 32:] == b[off + 32:]
            assert str(f.message.recent_blockhash) == bh
            assert prep.recheck(i, f).matched == prep.policy[i].matched
        # a different launch tx (other mint) is refused by recheck of this prep
        with fake_api("split") as c2:
            other = c2.prepare_launch(creator=addr(), name="S", symbol="S", uri="https://x/s.json", integrator=addr())
        with pytest.raises(TxVerificationError):
            prep.recheck(1, with_fresh_blockhash(other.txs[1], bh))


def test_v101_split_launch_stops_if_config_never_visible():
    with fake_api("split") as c, fake_rpc(visible_after=10**9) as (rpc, sent):
        with pytest.raises(RuntimeError, match="not visible.*stopped before sending the next tx"):
            c.launch(Keypair(), rpc, name="S", symbol="S", uri="https://x/s.json", integrator=addr(), _sleep=lambda s_: None)
        assert len(sent) == 1
