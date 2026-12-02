# Roadmap

Tredio runs on Solana devnet today; [MAINNET.md](MAINNET.md) lists what changes on mainnet.
This page is the order of work from here, and each item says where it stands now, so nothing in it surprises a reader of [JUDGES.md](JUDGES.md) or [SECURITY.md](SECURITY.md).

## Before mainnet

1. **Signers on their own hosts, and one in an enclave.**
   The five oracle signer keys are run by the team from one machine on devnet today.
   Each moves to its own host, and a signer in a hardware enclave, whose attestation anyone can check, joins the set, so the threshold rests on machines that fail independently.
2. **An independent audit, then the keys.**
   The programs have tests, fuzzing, static checks and a Lean model of the money rules, but no external audit yet.
   An audit firm reviews `tredio` next, and the upgrade authority and the admin role move behind a multisig.
3. **Fresher readings.**
   The oracle leaves any reading past its window out of the blend, so a slow source only narrows the index; mainnet runs every source on a paid plan.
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
