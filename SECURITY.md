# Security policy

## Reporting

Please report suspected vulnerabilities privately through GitHub's **"Report a vulnerability"** button on this repository's Security tab (private vulnerability reporting). Do not open a public issue for an unfixed problem. Include the affected component, a description, and steps to reproduce.

We aim to acknowledge reports within 3 business days.

## Scope and what can be fixed

| Component | Can it be changed? |
|---|---|
| `plinth_split` program `EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ` | **No.** The upgrade authority is burned. A program defect cannot be patched; we would publish an advisory and stop routing new launches to the affected path in the SDK, MCP server, API and web app. |
| `sdk/ts`, `sdk/py`, `mcp`, `api`, `web` | Yes, through new releases. |
| Raydium LaunchLab, CPMM, Lock | Third-party programs. Report to Raydium. |

## Design properties you can rely on

- No component in this repository accepts, stores or transmits a private key. The API returns unsigned transactions. The MCP server does too, except that a launch transaction also carries the signature of a fresh mint keypair, made over the blockhash returned with it; that key is then discarded (it holds no funds and no authority).
- The SDKs and the MCP server rebuild the exact expected instruction list from your inputs and refuse any transaction that differs, before signing.
- The program has no admin, no configuration change and no withdraw-to-Plinth instruction.
