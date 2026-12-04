# The enclave signer: one oracle signer in Google Cloud Confidential Space. Built from the repository
# root (gcloud builds submit --config deploy/enclave/cloudbuild.yaml). Its key is made in memory at
# start and never leaves; it signs only requests the coordinator's key signed; GET /attestation
# returns Google's token naming this image, the signer's address and the caller's nonce.
FROM caddy:2.10.2-alpine AS caddy

FROM node:22-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.7.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages ./packages
COPY apps/oracle ./apps/oracle
RUN pnpm install --frozen-lockfile --prod --filter @tredio/oracle...

FROM oven/bun:1.4.2-slim
WORKDIR /app
COPY --from=deps /app ./
COPY deployments ./deployments
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
COPY deploy/enclave/Caddyfile deploy/enclave/Caddyfile.origin /etc/caddy/
COPY deploy/enclave/start.sh /usr/local/bin/start-enclave-signer
RUN mkdir -p /data /config
# Everything here is public: the attestation token lists the image's environment and any override.
# No STATE_DIR: the enclave has no disk, so its counts and the run ids it signed live in memory (its key is new at every boot).
ENV NODE_ENV=production PORT=4610 SIGNER_KEY=generate ATTESTATION=confidential-space SOLANA_CLUSTER=devnet XDG_DATA_HOME=/data XDG_CONFIG_HOME=/config
# The secrets are not here: Secret Manager releases each only to this image's digest, through the
# workload identity provider that trusts production Confidential Space attestations
# (apps/oracle/src/enclave-secret.ts). LUNARCRUSH_SECRET holds the LunarCrush keys (read at start and
# every hour); TLS_SECRET holds the TLS certificate chain and key as one PEM text (apps/oracle/src/enclave-tls.ts),
# written to memory-backed TLS_DIR for Caddy, so no boot asks Let's Encrypt.
ENV WIF_PROVIDER=//iam.googleapis.com/projects/1028146563841/locations/global/workloadIdentityPools/tredio-enclave/providers/confidential-space \
    LUNARCRUSH_SECRET=projects/tredio-514307/secrets/tredio-lunarcrush-keys/versions/latest \
    TLS_SECRET=projects/tredio-514307/secrets/tredio-enclave-tls/versions/latest \
    TLS_DIR=/dev/shm/tredio-tls
# The operator may set only these (public) values through VM metadata, and the signer's logs may be read.
LABEL "tee.launch_policy.allow_env_override"="COORDINATOR_KEY,SIGNER_DOMAIN"
LABEL "tee.launch_policy.log_redirect"="always"
EXPOSE 80 443
CMD ["/usr/local/bin/start-enclave-signer"]
