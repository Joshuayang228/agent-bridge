# Agent Bridge Relay Dockerfile (Multi-stage, non-root)
FROM node:22-slim AS builder

WORKDIR /app

ARG NPM_REGISTRY=https://registry.npmjs.org
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

RUN npm config set registry "$NPM_REGISTRY"
COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npx tsc

# 精简仅保留生产依赖（含已编译好的 better-sqlite3 原生模块）
RUN npm prune --omit=dev

FROM node:22-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json ./package.json
COPY web/ ./web/

RUN mkdir -p /home/node/.agent-bridge && chown -R node:node /app /home/node/.agent-bridge
USER node

EXPOSE 18790

HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD node -e "require('http').get('http://127.0.0.1:18790/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/index.js", "--relay"]
