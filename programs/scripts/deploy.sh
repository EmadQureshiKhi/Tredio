#!/usr/bin/env bash
# Upgrades Tredio's programs on a cluster from their reproducible builds and publishes their IDLs.
#
#   programs/scripts/deploy.sh devnet [tredio|tredio_faucet ...]
#
# Each program is built as SBPF v3 in the Solana Foundation's verifiable-build image (solana-verify build), its
# hash is compared with the hash of the bytes about to be written, the program is upgraded through a
# buffer, the deployed hash is read back, and the IDL is published on chain (program-metadata).
# When the Squads vault in deployments/<cluster>.json holds the upgrade authority (scripts/squads.ts),
# the deployer writes the buffer and the upgrade goes through the multisig: two members approve it
# before it runs. Otherwise the deployer is the upgrade authority and upgrades directly.
# Keys come from DEPLOY_KEYS (default ~/.config/tredio-solana/<cluster>): deployer.json pays and writes,
# <name>-program.json is the program keypair, squads-member-N.json the members. RPC from SOLANA_RPC_URL
# (default the public one).
# REUSE_BUILD=tredio=<sha256>,tredio_faucet=<sha256> deploys builds already made, if their hashes match.
# mainnet is refused here: its release goes through MAINNET.md.
set -euo pipefail

cluster="${1:-}"
shift || true
case "$cluster" in
  devnet) url="${SOLANA_RPC_URL:-https://api.devnet.solana.com}" ;;
  mainnet) echo "mainnet releases follow MAINNET.md, not this script" >&2; exit 1 ;;
  *) echo "usage: $0 devnet [tredio|tredio_faucet ...]" >&2; exit 1 ;;
esac
programs=("$@")
[ ${#programs[@]} -eq 0 ] && programs=(tredio tredio_faucet)

here="$(cd "$(dirname "$0")/.." && pwd)"
keys="${DEPLOY_KEYS:-$HOME/.config/tredio-solana/$cluster}"
deployer="$keys/deployer.json"
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
[ -f "$deployer" ] || { echo "missing $deployer" >&2; exit 1; }

for name in "${programs[@]}"; do
  case "$name" in
    tredio) key="$keys/tredio-program.json"; idl="$here/idl/tredio.json" ;;
    tredio_faucet) key="$keys/tredio_faucet-program.json"; idl="$here/idl/tredio_faucet.json" ;;
    *) echo "unknown program $name" >&2; exit 1 ;;
  esac
  id="$(solana address -k "$key")"
  echo "== $name ($id) on $cluster"
  so="$here/target/deploy/$name.so"
  if [ -n "${REUSE_BUILD:-}" ]; then
    # A reproducible build made earlier, named by the hash it must still have.
    expected="$(printf '%s\n' "$REUSE_BUILD" | tr ',' '\n' | sed -n "s/^$name=//p")"
    [ -n "$expected" ] || { echo "REUSE_BUILD names no hash for $name (name=sha256,...)" >&2; exit 1; }
    built="$(solana-verify get-executable-hash "$so")"
    [ "$built" = "$expected" ] || { echo "$so is not the reproducible build $expected" >&2; exit 1; }
  else
    # SBPF v3: since SIMD-0500 (devnet epoch 1224) clusters refuse to deploy SBPF v0, v1 and v2 programs.
    solana-verify build --library-name "$name" --arch v3 --cargo-build-sbf-args="--tools-version=v1.57" "$here"
    built="$(solana-verify get-executable-hash "$so")"
  fi
  echo "reproducible build: $built"
  authority="$(solana program show "$id" --url "$url" | sed -n 's/^Authority: //p')"
  vault="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('squads', {}).get('vault', ''))" "$here/../deployments/$cluster.json")"
  if [ -n "$vault" ] && [ "$authority" = "$vault" ]; then
    # The Squads vault holds the upgrade authority: the deployer writes a buffer, and scripts/squads.ts
    # checks it, hands it to the vault and takes the upgrade through two members' approvals.
    buffer="$(solana program write-buffer "$so" --keypair "$deployer" --url "$url" --with-compute-unit-price 1000 --max-sign-attempts 50 | sed -n 's/^Buffer: //p')"
    [ -n "$buffer" ] || { echo "could not write the buffer" >&2; exit 1; }
    (cd "$here/.." && SOLANA_RPC_URL="$url" TREDIO_KEYS="$keys" bun scripts/squads.ts upgrade "$name" "$buffer" --expect "$built")
  else
    solana program deploy "$so" --program-id "$key" --keypair "$deployer" --upgrade-authority "$deployer" --url "$url" --with-compute-unit-price 1000 --max-sign-attempts 50
  fi
  deployed="$(solana-verify get-program-hash "$id" --url "$url")"
  echo "deployed: $deployed"
  [ "$built" = "$deployed" ] || { echo "the deployed bytes differ from the reproducible build" >&2; exit 1; }
  # The IDL goes through a buffer (the one-step write fails part way on large IDLs and leaves a
  # partial account). The metadata tool sends its chunks in a burst: use an RPC that allows it. The
  # deployer writes it as the IDL's delegated authority (squads.ts hand-over names it) once the vault
  # holds the upgrade authority; an IDL never changes what the program does.
  pm=(npx --yes @solana-program/program-metadata@0.11.0)
  buffer="$("${pm[@]}" create-buffer "$idl" -k "$deployer" --rpc "$url" --priority-fees 1000 | sed -n 's/.*[Bb]uffer: \([1-9A-HJ-NP-Za-km-z]*\).*/\1/p' | head -1)"
  [ -n "$buffer" ] || { echo "could not create the IDL buffer" >&2; exit 1; }
  "${pm[@]}" write idl "$id" --buffer "$buffer" --close-buffer -k "$deployer" --rpc "$url" --priority-fees 1000
  anchor idl fetch "$id" --provider.cluster "$url" > "/tmp/$name-idl.json"
  python3 -c "import json,sys; sys.exit(json.load(open('/tmp/$name-idl.json')) != json.load(open('$idl')))" || { echo "the on-chain IDL differs from $idl" >&2; exit 1; }
  echo "IDL on chain matches $idl"
done
echo "done: ${programs[*]} on $cluster"
