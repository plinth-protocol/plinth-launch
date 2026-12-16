# Installing the Plinth Launch MCP server

These steps are for AI coding agents (for example Cline) that set up MCP servers from a repository.

## Requirements

- Node.js 20 or newer (`node --version`).
- No API key, account or private key is needed. The server never asks for, receives or stores a wallet private key.

## Configuration

Add this entry to the MCP settings file of the client:

```json
{
  "mcpServers": {
    "plinth-launch": {
      "command": "npx",
      "args": ["-y", "@plinth-protocol/launch-mcp"]
    }
  }
}
```

Optional environment variables (add an `"env"` object to the entry only if needed):

| Variable | Default | Meaning |
|---|---|---|
| `PLINTH_API_URL` | `https://plinth-launch.atlas-edge.workers.dev/api` | Base URL of a Plinth Launch keyless API; set it to a self-hosted instance of `api/` (for example `http://127.0.0.1:8787`) |
| `PLINTH_RPC_URL` | none | Read-only Solana RPC, used only to read address lookup tables when verifying `kind: "lp"` claims |

The hosted API is not offered to U.S. persons or to users in the United States or its territories; requests from there are refused at the edge. Users in those locations cannot use the default API.

## Check that it works

1. Restart the client so it starts the server over stdio.
2. List the tools. Expected: `plinth_launch_token`, `plinth_register_integrator`, `plinth_integrator_status`, `plinth_build_claim`, `plinth_withdraw_owed`, `plinth_list_quotes`.
3. Call `plinth_list_quotes` with `{ "limit": 3 }`. It is read-only and returns launchable quote tokens.

## How transactions are handled

Tools that build transactions return unsigned transactions that the server has already checked against an exact instruction allowlist. The user's own wallet signs and sends them. For a launch, the server also adds the signature of a fresh, single-use mint keypair and then discards that key. Add only the wallet signature without changing the message, and send within about 60 seconds.
