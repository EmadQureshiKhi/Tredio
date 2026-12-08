# Mainnet

Tredio runs on Solana devnet today.
This file says what changes on mainnet, what will not be offered there, and the steps of a release.
Nothing is deployed on mainnet: [deployments/mainnet.json](deployments/mainnet.json) is the plan (`"status": "planned"`), with every address null except Circle's USDC mint.

## One switch

Every service reads `SOLANA_CLUSTER` (`devnet` or `mainnet`) and the operator console reads `NEXT_PUBLIC_SOLANA_CLUSTER`; the cluster picks `deployments/<cluster>.json` and the RPC hosts.
The app imports `deployments/devnet.json` in `frontend/src/lib/config.ts`, and switches with the one import marked `#mainnet` there.
The few other places that behave differently on mainnet carry a `#mainnet` comment.

## What changes on mainnet

| Area | Devnet | Mainnet |
| --- | --- | --- |
| Settlement asset | Tredio's test USDC from the `tredio_faucet` program. | Circle's USDC (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`); the faucet program is not deployed. |
| Oracle signers | Six keys, all run by the team, each on its own machine in a different region; one in a Confidential Space enclave with an attestation anyone can check; 4 of 6 must sign. | The same, with signers run by independent operators as well as the team. |
| Upgrade authority | A Squads v4 multisig, 2 of 3, whose three member keys the team holds (`scripts/squads.ts`); its vault is also the program's admin, and an operator key labels and pauses. | The same multisig structure with independent members and a time lock, holding both the upgrade authority and the admin. |
| Sponsor | 3 SOL a day, 0.5 SOL an hour, per-account allowances (0.015 SOL a day to start, growing with days traded and volume), 0.05 SOL a day per signer as the fallback. | Budgets sized from devnet's measured cost per sign-up and per trade, with alerts on the fee payer's balance; the per-instruction allowlist stays as it is. |
| Series | 24-hour and 7-day series, plus 15-minute test series (`seriesTestWindow` 900). | 24-hour and 7-day series only (`seriesTestWindow` 0). |
| House market maker | Funded from the faucet. | Funded with real USDC by hand, with its own loss limits. |
| Passkeys | Relying party `tredio.bid`. | The same relying party, so a passkey made on the site keeps working. |
| RPC | Helius free keys and the public endpoint. | A paid Helius plan; the public endpoint stays the last fallback. |
| x402 | Paid in test USDC, which clients must allow explicitly. | Paid in Circle's USDC on Solana mainnet. |

## Not on mainnet at launch

- **Perps on a trend's underlying asset through Phoenix.**
  Phoenix's perps programs run only on mainnet, opening a market needs Phoenix's API co-signature, and the service is not available in the United States, so it cannot be built and tested honestly on devnet.
  Tredio's own attention perps cover every trend instead.
- **Deposits from other chains.**
  People deposit USDC on Solana; bridging in is left to the wallet.

## Steps

1. **Freeze a release commit** on the main branch, with `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm test:programs`, `pnpm security` and `pnpm verify` (against devnet) all green.
2. **Build reproducibly**: `solana-verify build` for `tredio` at that commit, and record the executable hash.
3. **Create the multisig** that will hold the upgrade authority and the admin role, with independent members and a time lock; the devnet multisig `scripts/squads.ts` made is the rehearsal.
4. **Deploy** `tredio` with the deployer key, compare `solana-verify get-program-hash` with the build, then transfer the upgrade authority to the multisig (on devnet `bun scripts/squads.ts hand-over` names the deployer as the IDL's extra authority first, then hands the upgrade authority to the vault).
   [programs/scripts/deploy.sh](programs/scripts/deploy.sh) refuses mainnet on purpose: these steps are run by hand and checked at each one.
5. **Publish the IDL** through the program metadata program, as on devnet.
6. **Initialise** the config (Circle's USDC, the treasury, the sponsor and ticket-signer keys) and the registry with the six signer keys (five hosts and the enclave) and a threshold of 4.
7. **Start the signers** on their hosts, then the coordinator, keeper, indexer, sponsor and backend with `SOLANA_CLUSTER=mainnet`.
8. **Write the live deployment file** (`deployments/mainnet.json`, `status: "live"`) with every address and the build hash, and run `pnpm verify` and `pnpm audit:index` with `SOLANA_CLUSTER=mainnet`.
9. **Open the app** on the mainnet deployment (the `#mainnet` import in `frontend/src/lib/config.ts`), list a small set of trends, fund the house, and raise limits only after a week of clean audits.

## Before the first release

- An external audit of the `tredio` program.
- The signer hosts and the enclave signer running on devnet for a week, with `pnpm audit:index` and `pnpm verify:enclave` clean.
- A rehearsal of the whole release on devnet from a fresh deployer, following these steps.
- Every program account layout change ships with an instruction that reads the old layout, so no balance is stranded, as `upgrade_account` did for devnet's five first-layout accounts (SECURITY.md E4).
- Index method changes switch at one report, with perp opens, new series and book orders paused across the switch (`pause::PERPS`, `pause::SERIES`, `pause::BOOK`), never a blend whose direction can be computed ahead.
- No method rule moves an index with the clock alone: readings are held until their source sends a newer one (since 2026-12-06), so the next index cannot be computed from the published readings.
- The pro-rata haircut with an insurance fund in front of it switched on (`RULE_HAIRCUT`, `insurance_fee_bps`; in the program since the release of 2026-12-07 and on, on devnet, since then (Squads proposal 22); on at mainnet launch): when the perps pool cannot pay every claim, each close is paid the same share of its claim in any order, instead of first come (`SocializedLoss`).
- The enclave rule switched on (`set_enclave_rule`; on, on devnet, since 2026-12-07, Squads proposal 23): a report needs the attested enclave's signature, or the enclave silent for ten minutes and each update within 20% of the last index it signed; a listing always needs it. It takes the place of a per-hour limit, which, anchored on the history, fast reports could roll forward and, anchored on the clock, would leave foreseeable catch-up moves.
