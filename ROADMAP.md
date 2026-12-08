# Roadmap

Tredio runs on Solana devnet today; [MAINNET.md](MAINNET.md) lists what changes on mainnet.
This page is the order of work from here, and each item says where it stands now, so nothing in it surprises a reader of [JUDGES.md](JUDGES.md) or [SECURITY.md](SECURITY.md).

## Before mainnet

1. **Independent signers.**
   Six oracle signers run on six machines in six regions, one in a Confidential Space enclave whose attestation anyone can check, all run by the team.
   Next, signers run by independent operators join the set, so the threshold no longer rests on the team alone.
2. **An independent audit, then the keys.**
   The programs have integration tests, invariant fuzzing, static checks, a Lean model of the money rules, and an external review whose findings are fixed with regression tests ([SECURITY.md](SECURITY.md)).
   An independent audit firm reviews `tredio` next.
   The upgrade authority and the admin role sit behind a 2-of-3 Squads multisig on devnet; mainnet's members are independent, with a time lock.
3. **Fresher readings.**
   Since 2026-12-06 the oracle holds each reading until its source sends a newer one, so a slow source keeps its last value instead of moving the index with the clock; mainnet runs every source on a paid plan.
4. **Budgets that persist.**
   The sponsor's budgets live in memory and reset on a restart, harmless on devnet; they move to Postgres before launch.

## After launch

- **More than one operator.**
  Signers run by others beside the team's, and open keepers, so no single operator can stall the index or the markets.
- **More attention.**
  Further sources (video, forums, more languages) behind the same log-scale method.
- **More for agents.**
  More x402 resources (order flow, settlement feeds), and the MCP server's trade tools under per-agent policies.
- **Native apps.**
  The push notifications and attention alerts the web app sends today, in native mobile apps with passkeys.
