# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install full dependencies (dev + prod) for mastra build
COPY package.json package-lock.json ./
RUN npm ci

# Copy application source and clinical RAG corpus
COPY tsconfig.json ./
COPY src ./src

# Build Mastra bundle into /app/.mastra/output (includes Linux native deps)
RUN npm run build

FROM node:22-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production \
    PORT=4111 \
    MASTRA_DATA_DIR=/app/data

# Keep root package.json (name: "vismed-agent") so storage-paths resolves /app/data
COPY --chown=node:node package.json ./package.json
COPY --from=builder --chown=node:node /app/.mastra/output ./.mastra/output
COPY --from=builder --chown=node:node /app/src/mastra/rag/corpus ./src/mastra/rag/corpus

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

EXPOSE 4111

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4111/api').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]

CMD ["node", ".mastra/output/index.mjs"]
