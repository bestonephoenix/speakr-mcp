# syntax=docker/dockerfile:1
# speakr-mcp v2 — curated MCP sidecar for Speakr (Streamable HTTP)

FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

ENV NODE_ENV=production
ENV MCP_PORT=3000
ENV MCP_HOST=0.0.0.0
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${MCP_PORT}/health >/dev/null 2>&1 || exit 1

USER node
CMD ["node", "src/index.mjs"]
