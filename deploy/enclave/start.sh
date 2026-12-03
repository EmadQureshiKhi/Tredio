#!/bin/sh
# Runs Caddy and the signer; if either stops, the container stops and Confidential Space restarts it
# (with a new key, which the registry's admin then rotates in after checking its attestation).
set -eu
: "${SIGNER_DOMAIN:?set SIGNER_DOMAIN through the tee-env-SIGNER_DOMAIN metadata}"
: "${COORDINATOR_KEY:?set COORDINATOR_KEY through the tee-env-COORDINATOR_KEY metadata}"
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
caddy_pid=$!
bun apps/oracle/src/signer-server.ts &
signer_pid=$!
while kill -0 "$caddy_pid" 2>/dev/null && kill -0 "$signer_pid" 2>/dev/null; do sleep 5; done
echo "a process stopped; exiting so the enclave restarts" >&2
exit 1
