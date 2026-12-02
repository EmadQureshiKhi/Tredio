# Tredio indexer. Build from the repository root: docker build -f apps/indexer/Dockerfile .
FROM node:22-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.7.0 --activate
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages ./packages
COPY apps/indexer ./apps/indexer
RUN pnpm install --frozen-lockfile --prod --filter @tredio/indexer...

FROM oven/bun:1.4.2-slim
WORKDIR /app
COPY --from=deps /app ./
# The program ids come from the deployments file at the repo root.
COPY deployments ./deployments
ENV NODE_ENV=production PORT=4700
EXPOSE 4700
USER bun
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD bun -e "fetch('http://localhost:4700/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["bun", "apps/indexer/src/index.ts"]
