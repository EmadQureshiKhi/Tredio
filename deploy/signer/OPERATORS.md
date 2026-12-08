# Running a Tredio oracle signer

Tredio's index for a trend changes only when a threshold of the registry's signer keys signs a report.
Today the team runs every signer: five hosts on separate machines and one inside an attested enclave.
Independent operators, each holding a key the team never sees, are how that changes: once enough of the set is run by others, the team's keys alone can no longer reach the threshold.
This page is for someone outside the team who is willing to run one.

## What a signer does

A signer answers only proposals the coordinator signed, and signs a report only after it has checked it itself:

- it reads the chain on its own (the registry, each trend's listing and the terms it binds);
- it counts every reading again at its public source over the same window (Bluesky, Wikipedia, Hacker News, and LunarCrush when you give it a key);
- it recomputes every index with the published method (`packages/sdk/src/method.ts`) and refuses one more than a point from its own;
- it refuses readings that name nothing, windows older than ones it already signed, and run ids far from its clock.

It holds no funds and sends no transactions: the coordinator collects the signatures and submits the report, and the registry checks them on chain.
[apps/oracle/docs/index-method.md](../../apps/oracle/docs/index-method.md) describes the method and every check.

## What you need

- A Linux host with Docker (1 vCPU and 1 GB of memory are enough), reachable on ports 80 and 443.
- A DNS name pointing at it (Caddy gets its certificate from Let's Encrypt).
- Optionally your own Helius keys (chain reads; otherwise Solana's public endpoint) and LunarCrush keys (without one, your signer cannot count LunarCrush readings, and refuses reports where LunarCrush carries more than half of an index, which happens on trends read only by LunarCrush and Bluesky).

## Steps

1. Get the code: `git clone https://github.com/EmadQureshiKhi/Tredio tredio && cd tredio && pnpm install`.
2. Make your key on the host, and keep it there:
   `bun apps/oracle/src/new-signer-key.ts deploy/signer/keys/oracle-signer.json`
   (or `solana-keygen new --no-bip39-passphrase -o deploy/signer/keys/oracle-signer.json`).
   It prints your signer address; nobody else ever needs the file.
3. Settings: `cp deploy/signer/signer.env.example deploy/signer/env/signer.env` and add your own keys if you have them.
4. Start it: `cd deploy/signer && SIGNER_DOMAIN=<your host name> docker compose up -d --build`.
5. Check it: `curl https://<your host name>/health` shows your address, `"auth": "coordinator signature"`, and counters that start at zero.
6. Send the team your host name and the address from step 2, and nothing else.

## How a key joins the set

- The team checks that your host answers with that address and adds it to `deployments/devnet.json` (`oracle.operators` names who runs each signer) and to the coordinator's signer list.
- The registry's signer set changes only through the Squads multisig that is the program's admin: a proposal two members approve, public on chain (`bun scripts/squads.ts status`, and `pnpm audit:index` reports every change).
- The set the team moves to as operators join keeps the team below the threshold on its own, for example the enclave, two team hosts and three independent operators with a threshold of four; with the enclave rule on, every report also needs the enclave's attested key.

## Staying in step

- A method change switches at a dated time announced beforehand; update your host before it (`git pull && docker compose up -d --build`), since signers on different methods refuse each other's values.
- Your counts and the run ids you signed live in the `signer-state` volume; keep it across rebuilds.
- To leave, tell the team: your key comes out of the set through the multisig the same way.

## What anyone can check

- `pnpm audit:index --hours 24` attributes every report to the keys that signed it, judged by the set in force when it landed.
- Each signer's `/health` shows how many proposals it signed and refused, and why it last refused.
