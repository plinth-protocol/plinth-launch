# Changelog

## 1.0.0 - 2026-12-16

- `plinth_split` deployed to Solana mainnet: program `EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ`, binary sha256 `28c07a5b271a660c4e1c5e4c44078ab2bd4cf6baa22c148ca78ddf4eafef7b17` (43,944 bytes).
- Upgrade authority set to none (transaction `3KCR7kLyfLPcXCBnTV66aickEsWXFMah6mXBLBCSgREsXVsocPUxxChFgtsp7p526iQRcUnRgVaYpbDzH6ANUZcx`, slot 482,177,723).
- Instructions: `register`, `claim_curve`, `claim_lp`, `claim_withheld`, `withdraw_owed`. Split: integrator `floor(3x/4)`, Plinth the rest; creator 50 % of graduated LP fees and of Token-2022 withholdings.
- First public releases: `@plinth-protocol/launch` 1.0.0 (TypeScript SDK), `plinth-launch` 1.0.0 (Python SDK), `@plinth-protocol/launch-mcp` 1.0.0 (MCP server), API and web app source.
- Source comments translated to English for the public repository; a rebuild produces the same binary hash.
- Hosted web app `https://plinth-launch.atlas-edge.workers.dev/` and keyless API `https://plinth-launch.atlas-edge.workers.dev/api`; the SDKs and the MCP server use that API by default (`baseUrl` / `base_url` / `PLINTH_API_URL` for a self-hosted one).
