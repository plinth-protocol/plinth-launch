# Plinth Launch web app

Static, non-custodial launcher (Vite, no framework). Wallet connection uses Wallet Standard (`@wallet-standard/app`, `solana:signTransaction`).

- No server key, no fee sponsoring. The browser fetches an unsigned transaction from the API, verifies it with `@plinth-protocol/launch` (`prepareLaunch`, exact instruction allowlist), the user's wallet signs, then a mint key created in the browser signs its own creation.
- `?ref=<Solana address>`: a valid address becomes the integrator (75 % of platform fees) and is shown on screen. No `ref` means a direct launch (100 % Plinth). An invalid `ref` blocks the launch instead of silently switching to a direct launch.
- "Get my referral link" builds a `?ref=` link for your wallet.
- The first screen shows a "Verify it yourself" block (program ID, upgrade authority none, burn transaction, binary hash) with explorer links.
- U.S. access is blocked at the edge (`edge/`: Cloudflare Pages middleware, Cloudflare Worker, Netlify Edge examples) and by two self-attestation checkboxes. `edge/rpc-proxy/` is an optional same-origin RPC proxy.
- Terms of use: `public/terms.html` (draft, not legal advice, not yet in force).
- Config: `public/config.json` (`apiBaseUrl`, `rpcUrl`, `chain`, `programId`, `treasury`, `siteUrl`). The repository values are the hosted site's: `apiBaseUrl` `https://plinth-launch.atlas-edge.workers.dev/api`, `siteUrl` `https://plinth-launch.atlas-edge.workers.dev/` (base of `?ref=` links), `rpcUrl` `/rpc`. `programId` / `treasury` null means the package's mainnet constants. To self-host, edit `dist/config.json` after a build; no rebuild needed.

```bash
cd ../sdk/ts && npm install && npm run build && cd ../../web
npm install
npm run build    # -> dist/
npm test
```

`dist/` is intentionally empty in the repository; build it yourself or use the published site at <https://plinth-launch.atlas-edge.workers.dev/>.
