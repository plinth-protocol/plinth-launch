# Plinth Launch

Plinth Launch is a keyless toolkit for launching tokens on Raydium LaunchLab (Solana) that pays whoever brings the launch. Pass your own address as the integrator (`?ref=` on the web app, `integrator` in the SDK/MCP) and 75 % of the LaunchLab platform fees from every token launched through you go to that address, forever. The split is done by `plinth_split`, a small on-chain program with no admin key and a burned upgrade authority. Anyone can call the claim instructions. Nothing in this repository asks for, stores, or sends a private key: the API and MCP server only return unsigned transactions, and the SDKs check them against an exact instruction allowlist before your own wallet signs.

## Use it

| Service | Address |
|---|---|
| Web app | <https://plinth-launch.atlas-edge.workers.dev/> (your referral link: `https://plinth-launch.atlas-edge.workers.dev/?ref=<your Solana address>`) |
| Keyless builder API | `https://plinth-launch.atlas-edge.workers.dev/api` (endpoints under `/api/v1/...`, health `GET /api/health`) |

The SDKs and the MCP server use this API by default; nothing to configure:

```ts
import { PlinthClient } from "@plinth-protocol/launch";
const plinth = new PlinthClient();                                   // hosted API
const local = new PlinthClient({ baseUrl: "http://127.0.0.1:8787" }); // your own api/ instance
```

```json
{ "mcpServers": { "plinth-launch": { "command": "npx", "args": ["-y", "@plinth-protocol/launch-mcp"] } } }
```

The hosted API holds no keys: it returns unsigned transactions, and the SDKs verify every instruction before your wallet signs. It is rate-limited per IP and is not offered to U.S. persons or to users in the United States or its territories (requests from there are refused at the edge). To self-host, run [`api/`](api/README.md) and point the clients at it: `baseUrl` (TypeScript), `base_url` (Python), `PLINTH_API_URL` (MCP), `apiBaseUrl` in the web app's `config.json`.

## MCP server on Glama

[![plinth-protocol/plinth-launch MCP server](https://glama.ai/mcp/servers/plinth-protocol/plinth-launch/badges/score.svg)](https://glama.ai/mcp/servers/plinth-protocol/plinth-launch)

The MCP server is listed on [Glama](https://glama.ai/mcp/servers/plinth-protocol/plinth-launch), where its tools and quality score are shown.

## Verify it yourself

| What | Value |
|---|---|
| Program ID | [`EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ`](https://explorer.solana.com/address/EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ) |
| ProgramData | [`DMchQeo2Afqh5b3YUCZi1WgZZvKArbNm6ZNN9iyjHojn`](https://explorer.solana.com/address/DMchQeo2Afqh5b3YUCZi1WgZZvKArbNm6ZNN9iyjHojn) (43,989 bytes = 45-byte header + 43,944-byte program) |
| Upgrade authority | **none** (burned in [`3KCR7kLy…H6ANUZcx`](https://explorer.solana.com/tx/3KCR7kLyfLPcXCBnTV66aickEsWXFMah6mXBLBCSgREsXVsocPUxxChFgtsp7p526iQRcUnRgVaYpbDzH6ANUZcx), slot 482,177,723, 2026-12-16) |
| Deploy transaction | [`32wyyHBc…YtmKsLjeQe`](https://explorer.solana.com/tx/32wyyHBcHGEpBfUyqiTHLFoUMig3fpkuuB5gaLncJfiCt2cguRxiFXo5izcjD75qnUMm19LZ7kd75iYtmKsLjeQe) |
| Program binary | `plinth_split.so`, 43,944 bytes, sha256 `28c07a5b271a660c4e1c5e4c44078ab2bd4cf6baa22c148ca78ddf4eafef7b17` |
| Plinth treasury | [`3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA`](https://explorer.solana.com/address/3aitZB6Cyg6GpUHPRp1iQ6PdLBeD1bD1wZhkXweo9xqA) (compiled into the program) |
| Split rule | integrator `floor(x * 3 / 4)`, Plinth the rest (rounding dust goes to Plinth) |

Full transaction signatures:
- Burn: `3KCR7kLyfLPcXCBnTV66aickEsWXFMah6mXBLBCSgREsXVsocPUxxChFgtsp7p526iQRcUnRgVaYpbDzH6ANUZcx`
- Deploy: `32wyyHBcHGEpBfUyqiTHLFoUMig3fpkuuB5gaLncJfiCt2cguRxiFXo5izcjD75qnUMm19LZ7kd75iYtmKsLjeQe`

### Check the authority and the deployed bytes

```bash
solana program show EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ -u mainnet-beta   # Authority: none
solana program dump EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ onchain.so -u mainnet-beta
head -c 43944 onchain.so | sha256sum   # 28c07a5b271a660c4e1c5e4c44078ab2bd4cf6baa22c148ca78ddf4eafef7b17
```

### Rebuild from source

Our build environment for the deployed binary:

| Tool | Version |
|---|---|
| Agave `solana-cli` | 4.5.0 (src:889c59a6) |
| `cargo-build-sbf` | 4.5.0, platform-tools v1.57 (SBF rustc 1.95.0-dev) |
| Host `cargo` / `rustc` | 1.97.1 (`rustup toolchain install 1.97.1`) |
| OS | Ubuntu 24.04 (WSL2, x86_64) |

```bash
cd program
cargo +1.97.1 build-sbf
sha256sum target/deploy/plinth_split.so            # expect 28c07a5b...7b17, 43,944 bytes
cmp <(head -c 43944 ../onchain.so) target/deploy/plinth_split.so && echo identical
```

On 2026-12-16 we rebuilt this repository's `program/` in a fresh directory with the tools above and got the same sha256 and size. Source comments in this repository were translated to English after deployment; comments do not change the binary, and that rebuild confirms it. We do not guarantee the same hash on other machines or with other tool versions: Solana BPF builds are not reproducible across toolchain versions. `Cargo.lock` is committed and the crate `version` field (0.3.0) was left as built.

## How fees are split

All numbers are enforced by the program and by the LaunchLab platform config it creates; nobody can change them.

| Source | Integrator launch (`?ref=` / `integrator`) | Direct launch |
|---|---|---|
| Bonding-curve platform fee (1 % of each curve trade, LaunchLab `fee_rate` 10,000 / 1,000,000) | 75 % integrator / 25 % Plinth | 100 % Plinth |
| Graduated pool: LP fees on the platform's locked position (`claim_lp`) | creator 50 %, then the rest 75 % integrator / 25 % Plinth | creator 50 %, rest Plinth |
| Token-2022 transfer-fee withholdings, Plinth-configured mints (`claim_withheld`) | creator 50 %, then the rest 75 / 25 | creator 50 %, rest Plinth |

- Claims are permissionless: any wallet can call `claim_curve`, `claim_lp`, `claim_withheld`; it only pays rent and network fees.
- If a recipient token account cannot receive (frozen, owner changed), that share is kept in a per-recipient owed account and only the recipient can withdraw it (`withdraw_owed`).
- No admin, no config change, no withdraw-to-Plinth instruction exists. Instruction list and account layouts: [`program/IDL_PLINTH_SPLIT.json`](program/IDL_PLINTH_SPLIT.json).
- Raydium LaunchLab, CPMM and Lock are third-party programs that Raydium can upgrade. Plinth does not control them.

## Integrator share compared

Share of the platform fee that is paid to the integrator / referrer **and enforced on-chain**, for launches on the same rail. Only values we could verify from on-chain data are listed.

| Launchpad | On-chain integrator share of the platform fee | Evidence | Checked |
|---|---|---|---|
| Plinth Launch | **75 %** (`floor(3x/4)`), immutable | `program/src/split.rs`; program above, upgrade authority none | 2026-12-16 |
| StonkFun (LaunchLab platform config [`6BwHHDg3…`](https://explorer.solana.com/address/6BwHHDg3u1854jC8PDLXvR4spTcLNaoBxLJNGC4nTESt), name "StonkFun") | **0 %**: the 1 % curve platform fee and 100 % of the graduated-LP platform share go to a single system-owned wallet ([`5CEbueQn…`](https://explorer.solana.com/address/5CEbueQnq1Ym2uSSx2xXds3jQAqT1BDnkA59RZobSPAG)); the config has no integrator split | Mainnet account read, slot 482,182,062 (`fee_rate` 10,000, `platform_scale` 1,000,000, `creator_scale` 0, `fee_wallet` = `nft_wallet`) | 2026-12-16 |

Off-chain referral arrangements, if any, are not visible on-chain and are not reflected here. StonkFun operates other LaunchLab configs that were not checked for this table.

## Repository layout

| Path | What | Package |
|---|---|---|
| `program/` | `plinth_split` Solana program (Pinocchio 0.12), IDL | deployed, immutable |
| `sdk/ts/` | TypeScript client: build, verify, sign with your wallet | npm `@plinth-protocol/launch` |
| `sdk/py/` | Python client (httpx + solders) | PyPI `plinth-launch` |
| `mcp/` | MCP stdio server for AI agents | npm `@plinth-protocol/launch-mcp`, MCP registry `io.github.plinth-protocol/plinth-launch` |
| `api/` | Keyless unsigned-transaction builder API and permissionless claim crank (self-hostable) | hosted at `https://plinth-launch.atlas-edge.workers.dev/api` |
| `web/` | Static non-custodial launcher (Vite) and edge functions | hosted at <https://plinth-launch.atlas-edge.workers.dev/> |
| `docs/` | [`API.md`](docs/API.md) | |

Tests: `cd sdk/ts && npm install && npm test`, `cd sdk/py && pip install -e .[test] && python -m pytest -q tests`, `cd mcp && npm install && npm test`, `cd api && npm install && npm test`.

## Notices

- Not investment, financial, legal or tax advice. Plinth has no token. See [DISCLAIMER.md](DISCLAIMER.md).
- The hosted web app is not offered to U.S. persons or to users in the United States or its territories, or to sanctioned persons.
- Security reports: [SECURITY.md](SECURITY.md). License: [MIT](LICENSE).
