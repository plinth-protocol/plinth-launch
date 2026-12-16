# @plinth-protocol/launch-mcp

<!-- mcp-name: io.github.plinth-protocol/plinth-launch -->

MCP stdio server for [Plinth Launch](https://github.com/plinth-protocol/plinth-launch) (Raydium LaunchLab on Solana), built on the official `@modelcontextprotocol/sdk`. Give it a wallet address; it returns unsigned, locally verified transactions. **This server never asks for, receives or stores a private key. The agent's own wallet signs and sends.**

For launches, a fresh mint keypair is generated inside the server, signs the launch transaction over the blockhash returned with it, and is discarded (it holds no funds and no authority afterward). Add only your wallet's signature without modifying the message: a new blockhash would invalidate the mint signature, and the server cannot renew it. Send within about 60 seconds; if the blockhash expires, call `plinth_launch_token` again. When it returns two transactions, send the registration first, wait for confirmation, then send the launch before its blockhash expires (or call the tool again: the integrator is then registered, so you get a single launch transaction).

The SDK and the web app work differently because they keep the mint key until sending: they re-stamp each transaction with the latest blockhash right before the wallet signs, then add the mint signature.

## Tools

| Tool | Input | Output |
|---|---|---|
| `plinth_launch_token` | `wallet`, `name`, `symbol`, `uri`, `quoteMint` (default SOL), optional `integrator` (default = `wallet`), `directLaunch`, `initialBuy`, `slippageBps`, `computeUnitPrice` | `transactions` in send order (register first when needed) + instruction-level verification + fee split + cost |
| `plinth_register_integrator` | `payer`, optional `integrator` | unsigned tx (usually unnecessary: the first launch registers in the same tx) |
| `plinth_integrator_status` | `integrator` | registration, config check, unclaimed fees; PDAs checked against local derivation |
| `plinth_build_claim` | `payer`, `integrator`, `kind` (`curve` + `quoteMint`, `lp` + `pool`, or `withheld` + `mint`) | unsigned permissionless claim-and-split transaction(s) |
| `plinth_withdraw_owed` | recipient, `mint` | unsigned tx for a recipient to withdraw a share kept in its owed account |
| `plinth_list_quotes` | optional `search`, `limit` | launchable quote tokens (Raydium LaunchLab registry) |

Pass only your wallet address and that address becomes the integrator: **75 % of platform fees** from every token launched with it go to it **permanently**, enforced by an immutable on-chain program with no admin key; Plinth keeps 25 %.

## Run

```json
{ "mcpServers": { "plinth-launch": {
    "command": "npx", "args": ["-y", "@plinth-protocol/launch-mcp"] } } }
```

With no `PLINTH_API_URL` the server uses the hosted API `https://plinth-launch.atlas-edge.workers.dev/api`. To use your own instance of `api/`, add `"env": { "PLINTH_API_URL": "http://127.0.0.1:8787" }`.

| Env | Required | Meaning |
|---|---|---|
| `PLINTH_API_URL` | no | Base URL of a Plinth Launch API (keyless builder). Default `https://plinth-launch.atlas-edge.workers.dev/api`; see `api/` to self-host |
| `PLINTH_RPC_URL` | no | Read-only Solana RPC, used only to read address lookup tables when verifying `kind: "lp"` claims |

Every tool that returns a transaction first runs the SDK's exact instruction allowlist; a non-matching API response is returned as an error and nothing is signed. Program ID and treasury come from `@plinth-protocol/launch`.

Tests: `npm test` (stdio client against a fake API).

Not investment advice. Not offered to U.S. persons. MIT license.
