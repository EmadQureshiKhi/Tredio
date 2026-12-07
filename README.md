<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
    <img src="assets/readme/hero-dark.png" alt="Tredio: trade the world's attention, on Solana" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://tredio.bid"><b>Website</b></a>
  &nbsp;·&nbsp;
  <a href="https://app.tredio.bid"><b>App</b></a>
  &nbsp;·&nbsp;
  <a href="JUDGES.md"><b>Judges' guide</b></a>
  &nbsp;·&nbsp;
  <a href="SECURITY.md"><b>Security</b></a>
  &nbsp;·&nbsp;
  <a href="AGENTS.md"><b>For AI agents</b></a>
  &nbsp;·&nbsp;
  <a href="https://explorer.solana.com/address/HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN?cluster=devnet"><b>Program on devnet</b></a>
</p>

<br>

**Tredio lets you trade the world's attention.**

When something starts trending, Tredio lists it, and six oracle signers score its attention from 0 to 100; one signs from inside a hardware enclave whose attestation anyone can check.
Solana records a score only when four of the six signed its exact bytes, and the program checks every signature itself.
You trade that score with attention perps and with Up/Down series on Tredio's own on-chain order book, from Solflare or a passkey, without holding any SOL.

Tredio runs on Solana devnet with test USDC.
Every balance there is a test asset with no monetary value.
The team runs all six signers, the coordinator and the multisig's keys; every report needs the attested enclave's signature unless the enclave has signed nothing for ten minutes, and every host signs in turn ([JUDGES.md](JUDGES.md#known-limits-first) lists the limits first).

## Why trade attention

- **People already bet on what the internet will talk about**, in replies, group chats and polls, with nothing to settle on.
  Tredio gives that a number signed by six machines (all run by the team on devnet, one an attested enclave) and a market that settles on it.
- **A narrative moves before its price does, or without one at all.**
  A movie, a game launch, a court hearing or a person has no token to buy; a trend's index does, and a trend matched to a [Phoenix](https://phoenix.trade) market shows its price on the same axis, so you can see whether attention moved first.
- **Settlement nobody has to argue about.**
  An Up/Down series settles on the first signed report after its expiry, a public number every signer computed from the same readings, instead of a judgment call after the fact; with no signed report within 900 s of its expiry it has no settlement value, and two days after its expiry anyone may void it: each Up and each Down token then pays 0.50 USDC, so a complete set still returns 1 USDC (22 of 128 so far: twenty 15-minute drill series on the first day on devnet, when the oracle ran only during trials, and two whose trend only one source measured at the time; SECURITY.md J6).
- **It is hard to fake.**
  The index counts distinct creators across X, YouTube, TikTok, Reddit, Instagram and news (through LunarCrush), news coverage, Wikipedia readers and Bluesky, no source carries more than half of it (three quarters when Bluesky is the only other), Bluesky (which anyone can post to) at most a quarter, and each update moves at most 20%. Bluesky counts distinct people, so one account moves a trend nobody posts about under half a point however much it posts, and a hundred new accounts about 12 points ([SECURITY.md](SECURITY.md#scope-and-next-steps)).

<br>

## What you can trade

| Market | What it is | Rules the program enforces |
| --- | --- | --- |
| **Attention perps** | Long or short a trend's index, up to 3x. | A request fills at the next oracle report after it, never at a price already public; funding moves with the skew between longs and shorts; positions under a 10% maintenance margin are liquidated by anyone, for a reward. |
| **Up/Down series** | Will the index close above where it opened? 24-hour and 7-day series for every trend. | A complete set (one Up and one Down) costs 1 USDC and the winning side redeems for 1 USDC; every open series holds exactly 1 USDC per set; Up and Down trade on an on-chain order book in 0.001 USDC ticks. |
| **Trend coins** | A coin for each trend, on a bonding curve. | The floor price rises with the trend's peak attention and never falls; once the curve holds 2,000 USDC the coin graduates into a constant-product pool inside the program, with its liquidity locked. |

Whoever surfaced a trend first earns 15% of its perp fees and 10% of its coin fees.
Leaders can sell early access to their trade signals, followers can copy a trader's perps within their own caps, and Autopilot trades rules you write.
A trend that matches a market on [Phoenix](https://phoenix.trade), the perpetuals exchange on Solana, shows that market's price, funding and open interest beside its attention index, both on one percent axis, so you can see whether attention moved ahead of the price, with it or against it.
Tredio only reads Phoenix's public market data; an attention perp here is a position on attention alone, which can sit beside a position on the price itself.

Every live trend is also a **Blink**, a Solana Action: `app.tredio.bid/blink/<trend>` (or Copy Blink link in a trend's Share menu) shows its index and question with Up, Down and 2x perp buttons.
One transaction your own wallet signs and pays for opens your Tredio account if you have none, draws test USDC from the faucet, deposits and trades, so a trend can be traded from wherever its link is shared.
Any Blink client can open the same action (`solana-action:https://api.tredio.bid/v1/actions/trend/<trend>`), and the app's `actions.json` maps every trend page to it.

<p align="center">
  <img src="assets/readme/site.png" alt="The Tredio website: the headline Trade the World's Attention beside a still of the markets: a 3x attention perp, a Solana Up/Down series, an oracle report signed by 4 of 6 signers, and the order book" width="960">
</p>

## How it works

<p align="center">
  <img src="assets/readme/pipeline.png" alt="How a trade works: trading accounts and the six oracle signers send session trades and signed reports to the tredio program, which emits events the keeper acts on; pnpm audit:index and pnpm verify check it from chain data" width="960">
</p>

1. **Radar.** The backend reads LunarCrush (distinct creators on X, YouTube, TikTok, Reddit, Instagram and news), Bluesky, Wikipedia pageviews, Hacker News and Nansen flows, and proposes trends, which a language model helps review.
   A reading counts until its source sends a newer one, so an index changes only when a new reading arrives, never with the clock alone (a move the clock made could be computed ahead and traded at the next report; [index method](apps/oracle/docs/index-method.md)).
   GDELT news counts were part of the blend until 2026-12-06 and are out: through shared server addresses they came back only now and then, often a tenth of the day before.
2. **Oracle.** Every signer that signs a report has recomputed its indexes, counted every reading again at its source over the same window with the terms the trend's listing binds, and read the chain itself; the coordinator asks four of the six first, the enclave always and three of the five hosts from a window that turns every five minutes, so every host signs through the day; the others sign only in place of one that refuses, fails or is slow, and the program refuses a report without the enclave's signature unless the enclave has signed nothing for ten minutes. The six: five on their own machines in five regions, and one inside a Google Cloud Confidential Space enclave whose attestation anyone can check; the enclave reads its LunarCrush keys from Secret Manager, which releases them only to its exact image.
   Signers answer only requests the coordinator signed over the exact body, so no signer holds a secret that opens another.
   The coordinator submits a report once four have signed, as one transaction: an Ed25519 precompile instruction carrying the signatures, then `submit_report` over the same bytes.
3. **Registry.** The program counts distinct members of its signer set whose signatures cover exactly the report it received, clamps each move, and keeps a 96-point history for every live trend.
4. **Markets.** The keeper opens series, fills perp requests at the next report, settles expired series, liquidates, graduates full curves and returns rent from closed accounts.
5. **Accounts.** A trading account belongs to a wallet or a passkey.
   One approval grants a session key on the device, and the program lets that key do only the actions granted, until its end time, within a daily USDC cap.
6. **Fees.** Tredio's sponsor signs as fee payer for person-facing Tredio instructions only, after simulating them, within hourly and daily budgets.
   Each account's share starts small and grows with each day it trades and each 100 USDC it trades, counted across all of its keys.
   If a wallet changes a sponsored transaction, the app rebuilds it with the wallet paying its own fee.
7. **Fake accounts, without asking anyone who they are.** A sponsored account needs an activation ticket, which the API signs only after a short proof of work bound to that account, and within per-network caps; the work doubles for each account a network opens in an hour after its first three.
   Traders and callers rank only with a record (closed trades on several days; resolved calls and a trading account), and trades between accounts opened from one network do not build one.

## Why Solana

- **Signatures checked by the chain, cheaply.**
  The Ed25519 precompile verifies a threshold of oracle signatures in one instruction, so a 24-trend report costs about 23,400 compute units in 1,066 bytes with three signatures, measured in LiteSVM (each signature the live threshold of four adds is 110 bytes: 64 of signature, 32 of public key and 14 of offsets; a live 24-trend report with four signatures measured 1,190 bytes and about 25,200 compute units).
  The secp256r1 precompile verifies a passkey's WebAuthn assertion, so Face ID or a security key can own an account with no seed phrase.
- **An order book that lives on chain.**
  Each series' book is one zero-copy account with 128 maker seats and 128 orders a side; a session order that sweeps 40 makers costs about 67,800 compute units in 560 bytes.
  Every resting order, fill and fee is in program state anyone can read.
- **Someone else can pay.**
  A Solana transaction names its fee payer separately from its signers, so the sponsor pays fees and rent while the person's session key authorises the trade.
  An address lookup table keeps the passkey sign-up, with its compute budget, at 1,143 of 1,232 bytes.
- **Trading where people talk.**
  Solana Actions turn a trend link into a Blink: the API builds and simulates one transaction that the visitor's wallet signs and pays for, which opens an account, funds it and trades.
- **No single key can change the code.**
  Both programs' upgrade authority is a Squads v4 multisig vault that needs 2 of 3 members, so a release is a proposal two members approve; on devnet the deployer alone and a single approval were both refused, and `pnpm verify` reads the vault, the threshold and the members from chain data.
- **Tokens people can take with them.**
  Outcome tokens and trend coins can leave a trading account as SPL tokens in the owner's wallet, and come back.
- **Builds and interfaces anyone can check.**
  Both programs run builds reproduced with `solana-verify` in the Solana Foundation's image, and their IDLs are published on chain through the program metadata program, so explorers decode every instruction.

## Who can move what

| Actor | Can | Cannot |
| --- | --- | --- |
| The account's owner (wallet or passkey) | Everything on the account: withdraw, grant and revoke sessions, change its settings. | Act for any other account. |
| A session key | The actions it was granted (sets, orders, perps, coins, claims), until its end, within its daily USDC cap. | Withdraw, grant itself more, or act after it ends or is revoked. |
| Oracle signers | Together, at the threshold, record reports and listings. | Record anything with fewer signatures than the threshold, or move an index more than the clamp (20% of the last value) in one report. The clamp limits each report, so a threshold acting together could chain reports to any value within minutes; the public audit names the signers of every one. |
| The keeper, or anyone | Crank settled work: settle, fill perp requests at the next report, liquidate, cancel expired orders, close empty accounts. | Choose a price: fills use the report the program already holds. |
| The sponsor | Pay fees and rent for allowlisted Tredio instructions. | Sign for an account, or pay for admin, oracle or keeper instructions. |
| The upgrade authority: a Squads multisig, 2 of 3 | Deploy a new build, once two members approve its proposal. | Upgrade with one key: on devnet the deployer alone and a single approval were both refused. |
| The admin: the same multisig's vault | Set fees, the signer set, the registry's parameters and the pool's ceiling, resume paused areas, withdraw protocol fees to the treasury, once two members approve. | Act with one key: the deployer handed the role to the vault, and its old key is refused. Move USDC out of a trading account through any instruction. |
| The operator key | Label the team's accounts and pause areas. | Resume a paused area, or anything else the admin does. |

## On devnet

| | Address |
| --- | --- |
| `tredio` program | [`HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN`](https://explorer.solana.com/address/HLQE2bR9SvDDbk3UeksqdZkAUdVbt3CttV6ycWdeGRhN?cluster=devnet) |
| `tredio_faucet` program (test USDC) | [`8ezGsPiLTYxdEHz7NBiJL3Rx8fDYGG4tCKNpt21iRvMx`](https://explorer.solana.com/address/8ezGsPiLTYxdEHz7NBiJL3Rx8fDYGG4tCKNpt21iRvMx?cluster=devnet) |
| Attention index registry | [`DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc`](https://explorer.solana.com/address/DXT2hPqT82wucwxWPEz7gBdZwSKiSuQwp1BDiBnPwgCc?cluster=devnet) |
| USDC vault | [`7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e`](https://explorer.solana.com/address/7WYovdfeTKFxBJfXrXVP9xCaKLecYG9XbY4X3hnY6r3e?cluster=devnet) |
| Test USDC mint | [`3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF`](https://explorer.solana.com/address/3foYreJC49R3oCE1bUjcPjUDKkk1K9FFNzfB5x4N6egF?cluster=devnet) |
| Upgrade authority: Squads multisig, 2 of 3 | [`2ssMbchbwsjvPaa12y4b6ZMBYe8MRb1Be33YWqf7q83H`](https://explorer.solana.com/address/2ssMbchbwsjvPaa12y4b6ZMBYe8MRb1Be33YWqf7q83H?cluster=devnet), its vault [`8sxeMtUtjbrYbxo9uz8ejrnwoU1RsVDJFwEUrpUtrJsi`](https://explorer.solana.com/address/8sxeMtUtjbrYbxo9uz8ejrnwoU1RsVDJFwEUrpUtrJsi?cluster=devnet) |

Every address, the signer set and the build hashes are in [deployments/devnet.json](deployments/devnet.json).
On devnet the team holds all three of the multisig's member keys: the structure is the one mainnet uses, and the members' independence comes with mainnet.
The oracle's six signer keys are all run by the Tredio team; the enclave's key exists only inside the enclave.
The house market maker, the team's demo traders and every test account carry on-chain labels, so the app tags them as house or demo wherever they appear; `bun scripts/label-demo.ts list` shows every trading account and its label.
Devnet activity so far comes mostly from these labelled demo accounts, which trade every market end to end so the protocol can be seen working at any hour; outside testers and the public launch campaign follow as mainnet approaches.

## Check it yourself

```bash
pnpm install
pnpm judge           # every keyless check with timings, leaving the tree as it was (a good first command for a reviewing agent)
pnpm claims          # every claim in JUDGES.md: its files, test names and devnet transactions exist (--run also runs the cited tests)
pnpm verify          # programs, build hashes, signer set, the newest report's signatures, solvency, settled series, tests
pnpm audit:index     # every report and listing of the last 24 hours, each signature checked from chain data alone
pnpm recompute       # every live trend's latest index recomputed from the readings the API publishes, equal to what was signed
pnpm verify:enclave  # Google's attestation of the enclave signer, from a fresh nonce: hardware, image digest, its key in the signer set
bun scripts/squads.ts status   # the multisig, its members and threshold, and who may upgrade each program
```

`bun scripts/blink-e2e.ts` runs a Blink end to end on devnet from a new wallet (it needs a devnet keypair with a little SOL as `FUNDER_KEYPAIR`).

The audit replays every change of the signer set from the admin's transactions, so each report is judged by the set in force when it landed.
The enclave's image is public: `docker pull us-central1-docker.pkg.dev/tredio-514307/tredio-public/enclave-signer@<digest>` fetches the exact image its attestation names (the digest is in `deployments/devnet.json`).

They read devnet with no key, through Tredio's read-only RPC relay (the API's `POST /v1/rpc`, which carries bytes; every signature and hash is checked locally), with Solana's public endpoint as the fallback.
Add `--direct` to read only Solana's public endpoint, so nothing depends on a Tredio server (slower: roughly 3 to 4 minutes for `pnpm judge --quick` instead of about 30 seconds); `HELIUS_API_KEYS` or `SOLANA_RPC_URLS` use your own providers instead.
`pnpm audit:index` also runs every hour in [.github/workflows/audit.yml](.github/workflows/audit.yml).
To rebuild a program and compare it with what runs on devnet, see [SECURITY.md](SECURITY.md#the-deployed-code-is-this-source).

## Security

The programs are checked by LiteSVM integration tests, invariant fuzzing over random trading sequences, static rules and Clippy's security lints, Solana Fender's analysis, cargo-deny and cargo-audit, and a Lean 4 model of the money rules whose 20 theorems rest only on Lean's standard axioms.
Both programs' upgrade authority is a 2-of-3 Squads multisig.
An independent audit of the `tredio` program comes before mainnet ([ROADMAP.md](ROADMAP.md)).
[SECURITY.md](SECURITY.md) lists what each check covers, what it and an external review found, how each finding was fixed, and how to report an issue.

## Run it

You need Node 22, pnpm, Bun, Rust with the Agave 4.1.2 CLI and Anchor 1.2.2 (platform tools v1.57), and Postgres for the backend.

```bash
pnpm install
pnpm build:programs     # both programs, to programs/target/deploy
pnpm test:programs      # LiteSVM flows, fuzzing and the model's differential test (the built programs, and the Lean model: cd proofs && lake build)
pnpm test               # every TypeScript package
pnpm typecheck && pnpm lint
pnpm security           # the programs' static checks
```

[AGENTS.md](AGENTS.md) has every command, the environment each service needs and how to run the stack against devnet.

## Repository

<p align="center">
  <img src="assets/readme/repository.png" alt="What lives where: programs/ with tredio, tredio-faucet, tests and the deploy script, plus the Lean proofs; apps/ and backend/ with the oracle, the sponsor, keeper, indexer, market maker, demo traders, Autopilot and the API; and the clients: the app, the operator console, the website, the SDK, the MCP server and the agent skill" width="960">
</p>

<p align="center">
  <img src="assets/readme/tree.png" alt="Where to look: the programs folder, banded as the part to read first, then the proofs, the oracle, the sponsor, the SDK's audit helpers, the verify and audit scripts and the devnet deployment record" width="960">
</p>

## For AI agents

- [packages/mcp](packages/mcp/README.md): an MCP server that reads trends, markets and accounts straight from the program, verifies the oracle's signatures itself, buys full index history over x402, and trades from a session key only within a spending policy the user writes.
- [skills/tredio/SKILL.md](skills/tredio/SKILL.md): a skill that teaches an agent to read, verify and trade Tredio safely.
- x402: the API's paid routes settle a USDC transfer on Solana through Tredio's sponsor, so an agent needs USDC and no SOL.
- Solana Actions: `GET /v1/actions/trend/<trend>` describes a trend's trades and `POST` returns the transaction for any wallet to sign, so an agent or a wallet can trade Tredio from a URL ([backend/src/api/blinks.ts](backend/src/api/blinks.ts)).
- [llms.txt](llms.txt) maps this repository; [tredio.bid/llms.txt](https://tredio.bid/llms.txt) describes the hosted product.

## Built with

Solana, Anchor, Solflare and the Wallet Standard, `@solana/kit` with a Codama-generated client, Helius RPC, LiteSVM, solana-verify, Lean 4, Bun, Hono, Postgres and Next.js.
The index reads LunarCrush (social data from LunarCrush), Bluesky, Wikipedia, Hacker News, Nansen, CoinGecko and GeckoTerminal (and GDELT until 2026-12-06).

## License

[MIT](LICENSE).
