# Plinth Launch API (self-hostable)

Keyless HTTP API that builds **unsigned** Solana transactions for Raydium LaunchLab launches and `plinth_split` claims, plus a permissionless claim crank. The server holds no key, signs nothing and sends nothing: its RPC client allows only read methods (`getAccountInfo`, `getMultipleAccounts`, `getLatestBlockhash`, ...). Clients (`sdk/ts`, `sdk/py`, `mcp`, `web`) verify every transaction locally before the user's wallet signs.

```bash
npm install
PLINTH_RPC=https://api.mainnet-beta.solana.com PORT=8787 HOST=127.0.0.1 npm start   # Node >= 24 (runs .ts directly)
npm test
```

| Env | Default | Meaning |
|---|---|---|
| `PLINTH_RPC` | `https://api.mainnet-beta.solana.com` | read-only Solana RPC |
| `PORT`, `HOST` | `8787`, `127.0.0.1` | listen address |
| `PLINTH_SPLIT_IDL` | `../program/IDL_PLINTH_SPLIT.json` | program IDL (instruction layout, constants) |
| `PLINTH_RPC_DENY` | unset | optional regex of RPC hosts the server must refuse |

A hosted instance runs behind `https://plinth-launch.atlas-edge.workers.dev/api` (paths `/api/v1/...`). Endpoints, request/response fields and error codes: [docs/API.md](../docs/API.md). `src/crank.ts` (example config `crank.example.json`) can submit permissionless claims with a key you provide on your own machine; it refuses non-local RPCs unless you pass `--i-understand-mainnet`.

Note: human-readable `summary` / `warnings` strings are informational English text and may change between versions; machine-readable fields (`code`, `field`, transaction bytes) are stable.
