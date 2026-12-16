# @plinth-protocol/launch

Keyless TypeScript client for [Plinth Launch](https://github.com/plinth-protocol/plinth-launch) on Raydium LaunchLab (Solana). The API returns unsigned transactions; this package rebuilds the exact expected instruction list from your own inputs, refuses anything else, and then your own signer signs. **No private key is ever accepted, stored or transmitted by this package.**

```bash
npm install @plinth-protocol/launch @solana/web3.js
```

```ts
import { PlinthClient } from "@plinth-protocol/launch";
const plinth = new PlinthClient();   // hosted API https://plinth-launch.atlas-edge.workers.dev/api (DEFAULT_BASE_URL)
// self-hosted API: new PlinthClient({ baseUrl: "http://127.0.0.1:8787" })   (LOCAL_BASE_URL)
const { signature, mint } = await plinth.launch(
  { name: "Cat", symbol: "CAT", uri, integrator: MY_WALLET },  // 75 % of platform fees -> MY_WALLET, forever
  wallet,                                                       // { publicKey, signTransaction } or a Keypair you hold
  connection,                                                   // @solana/web3.js Connection
);
```

## Integrator

Pass your own address as `integrator`: 75 % of the platform fees of every token launched with it (bonding-curve platform fee, and the platform share of graduated LP fees after the creator's 50 %) go to that address permanently, split by the immutable `plinth_split` program (no admin key, upgrade authority burned). Omit it for a direct launch (100 % Plinth). The first launch registers the integrator inside the same transaction; the launcher pays that rent once.

## What is checked before signing

`prepareLaunch`, `prepareRegister`, `prepareClaim` match the API's transaction instruction by instruction (program, data bytes, every account, signer/writable flags) against a list rebuilt locally:

- System: only `Transfer(payer -> own WSOL ATA, initialBuy.amountIn)`.
- Token / Token-2022: only `SyncNative` and `CloseAccount(own WSOL ATA -> payer)`; ATA: only `create_idempotent` for the expected owner and mint.
- ComputeBudget: limit <= 1,400,000; price only if you passed `computeUnitPrice`, at exactly that value.
- LaunchLab: only `initialize_v2` (platform config derived from the integrator; creator, name, symbol, uri, curve = your input) and `buy_exact_in` (your amount, minOut > 0).
- `plinth_split`: only `register`, `claim_curve`, `claim_lp`, `claim_withheld`, `withdraw_owed`, with every PDA and ATA re-derived.
- Memo: only `"plinth"` where the program needs it. Any other program, unreferenced account or unexpected lookup table: refused.

Split launches (`txs`: register, then launch) are verified tx by tx and sent in order; `launch()` stops if one fails.

## API

`buildLaunch | buildRegister | buildClaim` (raw unsigned tx), `prepareLaunch | prepareRegister | prepareClaim` (build + verify), `launch | register | claim` (prepare + sign + send), `claimWithheld`, `withdrawOwed`, `quotes(search?)`, `integrator(addr)`, `health()`, helpers `deriveIntegratorPdas`, `splitAmount`, `isValidAddress`, `signTx`, `sendSigned`. Mainnet program ID and treasury are package constants (`PLINTH_SPLIT_PROGRAM_ID`, `PLINTH_TREASURY`). The hosted API is not offered to U.S. persons; run `api/` yourself and pass `baseUrl` to use your own. HTTP contract: [docs/API.md](https://github.com/plinth-protocol/plinth-launch/blob/main/docs/API.md).

Tests: `npm test` (fake HTTP API with malicious response modes).

Not investment advice. Not offered to U.S. persons. MIT license.
