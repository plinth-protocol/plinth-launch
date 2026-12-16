# plinth-launch (Python)

Keyless Python client for [Plinth Launch](https://github.com/plinth-protocol/plinth-launch) on Raydium LaunchLab (Solana), built on httpx and solders. **No private key is accepted or stored; your signer object signs in your own process.**

```bash
pip install plinth-launch
```

```python
from plinth_launch import PlinthClient
plinth = PlinthClient()   # hosted API https://plinth-launch.atlas-edge.workers.dev/api (DEFAULT_BASE_URL)
# self-hosted API: PlinthClient(base_url="http://127.0.0.1:8787")   (LOCAL_BASE_URL)
signature, mint = plinth.launch(my_signer, RPC_URL, name="Cat", symbol="CAT", uri=uri, integrator=MY_WALLET)
```

`my_signer` is anything with `pubkey()` and `sign_message(bytes)` (a solders `Keypair`, an HSM or remote-wallet wrapper). `integrator`: 75 % of platform fees from launches carrying it go to that address permanently (immutable split program, no admin key); omit it for a direct launch.

The same exact instruction allowlist as the TypeScript SDK runs before signing (`plinth_launch/policy.py`). PDA derivation and the 75/25 split are cross-checked against the TypeScript SDK (`tests/vectors_from_ts.json`). Also: `claim_withheld(...)`, `withdraw_owed(...)`, `prepare_claim(..., kind="withheld")`, `prepare_withdraw_owed(...)`.

Tests: `pip install -e .[test] && python -m pytest -q tests`.

Not investment advice. Not offered to U.S. persons. MIT license.
