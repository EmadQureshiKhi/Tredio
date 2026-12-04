# Built from the repository root: docker build -f apps/oracle/Dockerfile .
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
ENV NODE_ENV=production PORT=4600
# A signer host's state (STATE_DIR; deploy/signer mounts a volume here). It exists in the image owned
# by bun, so a new named volume takes that owner and the signer can write to it.
RUN mkdir -p /var/lib/tredio-signer && chown bun:bun /var/lib/tredio-signer && chmod 700 /var/lib/tredio-signer
EXPOSE 4600
USER bun
HEALTHCHECK --interval=30s --timeout=5s CMD bun -e "fetch('http://localhost:4600/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "apps/oracle/src/index.ts"]
