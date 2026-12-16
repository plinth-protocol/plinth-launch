# plinth_split

Solana program (Pinocchio 0.12, no Anchor) that splits Raydium LaunchLab platform fees between an integrator and the Plinth treasury. Deployed at `EhkPGLfxZXmQDKyeRCZ1NSoRipy8rDpa3eWpgE1uBmLQ` with the upgrade authority burned; see the repository README for verification steps.

| # | Instruction | Who can call | What it does |
|---|---|---|---|
| 0 | `register` | anyone (payer pays rent) | Creates the integrator's LaunchLab platform config (admin = program PDA, fee and NFT wallet = integrator vault) and state. Idempotent. The name/web/image arguments are used only if the integrator signs. |
| 1 | `claim_curve` | anyone | Pulls the bonding-curve platform fees into the vault and pays integrator `floor(3x/4)`, Plinth the rest. |
| 2 | `claim_lp` | anyone | Collects graduated-pool LP fees from the locked position: creator `floor(d/2)`, then the vault balance 75 / 25. |
| 3 | `claim_withheld` | anyone | Token-2022 transfer-fee withholdings of Plinth-configured mints: creator half, rest 75 / 25. |
| 4 | `withdraw_owed` | the recipient only | Withdraws a share that was kept in the recipient's owed account because its token account could not receive. |

There is no admin, no configuration change and no withdraw-to-Plinth instruction. Accounts, discriminators, errors and log formats: [`IDL_PLINTH_SPLIT.json`](IDL_PLINTH_SPLIT.json).

```bash
cargo +1.97.1 test --release   # unit, invariant and property tests (host)
cargo +1.97.1 build-sbf        # target/deploy/plinth_split.so
```
