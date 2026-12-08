# Deploying Tredio

The server side (Postgres, the API, the sponsor, the oracle coordinator and every service) runs on one machine with Docker Compose, behind Caddy for TLS; the oracle's signers do not run there.
Each oracle signer runs on a host of its own, from [signer/](signer).
The three sites (app, console, website) run on Vercel.
The programs are already on Solana devnet; their addresses come from `deployments/devnet.json`, which every image reads.

## The machine

Any Linux host with Docker and 2 GB of memory or more works.
`api.tredio.bid` and `relay.tredio.bid` point at it through Cloudflare's proxy, with the SSL mode at Full (strict), and the host's firewall opens ports 80 and 443 only to [Cloudflare's ranges](https://www.cloudflare.com/ips).
Caddy gets its certificates over HTTP-01 through the proxy and redirects to HTTPS itself, so Cloudflare's "Always Use HTTPS" stays off.
The [Caddyfile](Caddyfile) takes the visitor's address from `CF-Connecting-IP` only on requests from those ranges and passes it on as the one `X-Forwarded-For` entry, so the API and the sponsor run with `TRUSTED_PROXY_HOPS=1`.
Without a proxy in front, point the names straight at the machine and open 80 and 443 to everyone; nothing else changes.

```bash
git clone https://github.com/EmadQureshiKhi/Tredio tredio && cd tredio/deploy
mkdir -p env keys
```

Create one env file per service in `deploy/env/`, starting from the `.env.example` beside its code, with addresses inside the Compose network.
Service keypairs go in `deploy/keys/` (gitignored) and are named in each env file; set `SOLANA_CLUSTER=devnet` and `HELIUS_API_KEYS` in each.

| File | Start from | Inside the network |
| --- | --- | --- |
| `postgres.env` | `POSTGRES_USER=tredio`, `POSTGRES_PASSWORD=...`, `POSTGRES_DB=tredio` | |
| `backend.env` | `backend/.env.example` | `DATABASE_URL=postgres://tredio:...@postgres:5432/tredio`, `INDEXER_DATABASE_URL=...@postgres:5432/tredio_indexer`, `STATUS_SERVICES` listing each service's `http://<name>:<port>/health`, `TRUSTED_PROXY_HOPS=1` |
| `relayer.env` | `apps/relayer/.env.example` | `ALLOWED_ORIGINS=https://app.tredio.bid`, `TRUSTED_PROXY_HOPS=1` |
| `oracle.env` | `apps/oracle/.env.example` | `BACKEND_URL=http://backend:4000`, `SIGNER_URLS` naming the five signer hosts, `SIGNER_TOKEN` |
| `keeper.env` | `apps/keeper/.env.example` | |
| `indexer.env` | `apps/indexer/.env.example` | `DATABASE_URL=...@postgres:5432/tredio_indexer` |
| `market-maker.env` | `apps/market-maker/.env.example` | The state file is on the `mm-state` volume. |
| `autopilot.env` | `apps/autopilot/.env.example` | `DATABASE_URL=...@postgres:5432/tredio`, `AUTOPILOT_SPONSOR_URL=http://relayer:4100` |
| `topup.env` | `apps/topup/.env.example` | The fleet refill: which keys it keeps funded, and from which treasury key. |
| `activity.env` | `apps/activity/.env.example` | `API_URL=http://backend:4000`, `FUNDER_KEYPAIR=/run/secrets/fleet-treasury.json`, `ADMIN_KEYPAIR` empty; the personas file and every persona's wallet, session and identity keys in `keys/activity/` (accounts opened and labelled beforehand). |

The hosted backend needs a new database: its schema (`backend/src/db/schema`) is applied on start.
Then:

```bash
docker compose up -d --build
docker compose ps
curl https://api.tredio.bid/v1/status
```

`/v1/status` lists every service's health; each service also answers `/health` and `/live` inside the network, and `autoheal` restarts one that stops answering.

## The signers

Five of the six signers run [signer/docker-compose.yml](signer/docker-compose.yml), each on its own host (the sixth is the enclave signer, below): the signer server and Caddy for TLS, under a name such as `signer-1.tredio.bid`.
Someone outside the team who runs a signer follows [signer/OPERATORS.md](signer/OPERATORS.md): their key is made on their host and never leaves it, and `deployments/devnet.json` (`oracle.operators`) names who runs each key.

```bash
cd deploy/signer
mkdir -p env keys
# env/signer.env: COORDINATOR_KEY (the oracle submitter's public key), SOLANA_CLUSTER, HELIUS_API_KEYS
# keys/oracle-signer.json: this signer's keypair, never copied anywhere else
SIGNER_DOMAIN=signer-1.tredio.bid docker compose up -d --build
```

A signer answers only requests the coordinator signed over the exact body (checked against `COORDINATOR_KEY`), recomputes every index from the readings, counts the readings again itself over the same windows with the terms each trend's listing binds, and reads the chain itself before it signs (`apps/oracle/docs/index-method.md`).
A signer host holds `LUNARCRUSH_API_KEYS` so it counts LunarCrush readings too. The enclave cannot hold a secret in its published environment: it reads the keys from Secret Manager (`tredio-lunarcrush-keys`), which grants `roles/secretmanager.secretAccessor` only to the principal set of the enclave image's digest in the `tredio-enclave` workload identity pool (provider `confidential-space`, production Confidential Space only). After building a new image, grant its digest and revoke the old one:

```bash
gcloud secrets add-iam-policy-binding tredio-lunarcrush-keys --role=roles/secretmanager.secretAccessor \
  --member="principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/tredio-enclave/attribute.image_digest/sha256:<digest>"
```
No signer holds a secret that opens another: reading one host's settings gives nobody a way to ask the others.
The registry trusts the keys in `deployments/devnet.json` (`oracle.signers`: the five hosts in `oracle.hosts` and the enclave's) with a threshold of 4; replacing a signer is `set_signers` by the admin.

Each host keeps its counts and the run ids it signed on the `signer-state` volume (`STATE_DIR=/var/lib/tredio-signer`), so a restart or a rebuild does not count every live reading again; `docker compose down -v` removes it.
The coordinator asks four signers first, the enclave and three hosts from a window that slides by one host every five minutes (`SIGNER_ROTATION_SEC`), so every host signs reports through the day and counts every live reading once; the others are asked only in place of one that refuses, fails or is slow (`SIGNER_HEDGE_MS`, 8 s), and `SIGNER_PRIMARY_URLS` in `oracle.env` fixes the set instead (`apps/oracle/docs/index-method.md`, "Which signers sign").
Each signer's `/health` counts, per source, the requests it sent, the values it found, its failures by reason and its cache hits, and each LunarCrush key by a fingerprint (the first 8 hex characters of its SHA-256).

## The enclave signer

The sixth signer runs in Google Cloud Confidential Space ([enclave/](enclave)): a hardened image on an AMD SEV Confidential VM that runs one container and lets no one log in.
Everything in its environment appears in its attestation, so it holds no secret: it makes its key in memory, answers only to requests the coordinator's key (the oracle submitter) signed, and reads the chain over the public RPC.

```bash
# The image, built from a commit and pushed to Artifact Registry
gcloud builds submit --config deploy/enclave/cloudbuild.yaml --substitutions=_TAG=<commit> .
# The VM: a service account with roles/confidentialcomputing.workloadUser, roles/logging.logWriter and read access to the image
gcloud compute instances create tredio-enclave --zone=europe-west4-a --machine-type=n2d-standard-2 \
  --confidential-compute-type=SEV --shielded-secure-boot \
  --image-project=confidential-space-images --image-family=confidential-space \
  --service-account=tredio-enclave@<project>.iam.gserviceaccount.com --scopes=cloud-platform --tags=tredio-web \
  --metadata="^~^tee-image-reference=<image>@sha256:<digest>~tee-restart-policy=Always~tee-container-log-redirect=true~tee-env-COORDINATOR_KEY=<oracle submitter>~tee-env-SIGNER_DOMAIN=signer-6.tredio.bid"
# Record the image and its digest in deployments/devnet.json (enclave), then add its key once its attestation verifies
bun scripts/set-signers.ts --enclave
pnpm verify:enclave
```

A restart gives the enclave a new key: run `bun scripts/set-signers.ts --enclave` again, which adds the new key only after its attestation verifies and, with the enclave rule on, moves the rule to it in the same proposal (rule off, new set, rule on). Listings need the enclave, so they wait until it runs (93 s from the restart when it was run live on 2026-12-07); reports go on meanwhile. Google's host maintenance does not restart the VM (its maintenance policy keeps it running), so a restart comes from a new image or a failure.
The enclave reads its LunarCrush keys at start and again every hour, so a key added to `tredio-lunarcrush-keys` is used without a reboot.

The enclave keeps no disk, so a Caddy that asks Let's Encrypt asks again at every boot, and Let's Encrypt issues at most five certificates for one hostname in a week.
Instead the image names a second secret, `tredio-enclave-tls` (`TLS_SECRET`): one PEM text with the certificate chain (server certificate first) and its private key, here a Cloudflare Origin CA certificate for `signer-6.tredio.bid` (Cloudflare's SSL mode for the zone must be Full or Full (strict)).
At start `apps/oracle/src/enclave-tls.ts` reads it through the image's attestation like the LunarCrush keys, checks that the key belongs to the certificate, that it covers `SIGNER_DOMAIN` and has not expired, writes both to `/dev/shm/tredio-tls` (memory, mode 600) and only then starts Caddy with `Caddyfile.origin`.
While the secret cannot be read it retries (30 s, doubling up to 10 minutes) and logs why; it never falls back to Let's Encrypt, and the enclave is unreachable meanwhile (Cloudflare answers 525), while the five hosts still reach the threshold of 4 once the enclave has been silent for 600 s, each update then within 20% of the last index the enclave signed.

```bash
cat origin-cert.pem origin-key.pem | gcloud secrets versions add tredio-enclave-tls --data-file=-
```

Every new image needs its digest granted on both secrets (`tredio-lunarcrush-keys` and `tredio-enclave-tls`, as above) before it boots, and the old digest revoked from both.
An image built without `TLS_SECRET` falls back to Let's Encrypt (`Caddyfile`).

## The sites

Create three Vercel projects from the repository, with these root directories and environment variables:

| Project | Root directory | Domain | Environment |
| --- | --- | --- | --- |
| App | `frontend` | `app.tredio.bid` | `NEXT_PUBLIC_API_URL=https://api.tredio.bid`, `NEXT_PUBLIC_SPONSOR_URL=https://relay.tredio.bid`, `NEXT_PUBLIC_APP_URL=https://app.tredio.bid`, `NEXT_PUBLIC_HELIUS_KEYS` (origin-locked keys), `NEXT_PUBLIC_PASSKEY_RP_ID=tredio.bid` |
| Console | `admin` | `admin.tredio.bid` | `NEXT_PUBLIC_BACKEND_URL=https://api.tredio.bid`, `NEXT_PUBLIC_SOLANA_CLUSTER=devnet`, `NEXT_PUBLIC_ADMIN_WALLETS=...` |
| Website | `landing-page` | `tredio.bid` | `NEXT_PUBLIC_APP_URL=https://app.tredio.bid`, `NEXT_PUBLIC_BACKEND_URL=https://api.tredio.bid`, `NEXT_PUBLIC_SITE_URL=https://tredio.bid`, `NEXT_PUBLIC_SOURCE_URL` (the public repository) |

Each domain is a DNS-only CNAME to the target Vercel shows for it, with `www.tredio.bid` redirecting to `tredio.bid`.
Keep "Include files outside the root directory" on: the sites import `packages/` and `deployments/`.

## Checking a deployment

```bash
pnpm verify --chain-only
pnpm audit:index --hours 2
pnpm verify:enclave
```
