#!/bin/sh
# Runs Caddy and the signer; if either stops, the container stops and Confidential Space restarts it
# (with a new key, which the registry's admin then rotates in after checking its attestation).
#
# TLS: with TLS_SECRET set (the image sets it), the certificate and key come from Secret Manager
# through this image's attestation and are written to memory-backed storage (TLS_DIR) before Caddy
# starts with Caddyfile.origin; a read that fails is retried with a growing wait and logged, and
# Let's Encrypt is never asked. Without TLS_SECRET, Caddy gets a Let's Encrypt certificate at start
# (Caddyfile), which Let's Encrypt allows five times a week per hostname.
set -eu
: "${SIGNER_DOMAIN:?set SIGNER_DOMAIN through the tee-env-SIGNER_DOMAIN metadata}"
: "${COORDINATOR_KEY:?set COORDINATOR_KEY through the tee-env-COORDINATOR_KEY metadata}"
caddyfile=/etc/caddy/Caddyfile
if [ -n "${TLS_SECRET:-}" ]; then
	export TLS_DIR="${TLS_DIR:-/dev/shm/tredio-tls}"
	bun apps/oracle/src/enclave-tls.ts
	caddyfile=/etc/caddy/Caddyfile.origin
fi
caddy run --config "$caddyfile" --adapter caddyfile &
caddy_pid=$!
bun apps/oracle/src/signer-server.ts &
signer_pid=$!
while kill -0 "$caddy_pid" 2>/dev/null && kill -0 "$signer_pid" 2>/dev/null; do sleep 5; done
echo "a process stopped; exiting so the enclave restarts" >&2
exit 1
