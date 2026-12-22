FROM node:24-slim AS builder

WORKDIR /app
ENV NODE_OPTIONS="--dns-result-order=ipv4first"
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY src/ ./src/
COPY web/ ./web/
COPY scripts/reference/ ./scripts/reference/
COPY scripts/eval-skills/ ./scripts/eval-skills/
COPY eval-skills/ ./eval-skills/
RUN npm run build

FROM node:24-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV DB_PATH=/data/tank-arena.db
ENV NODE_OPTIONS="--dns-result-order=ipv4first"

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund
COPY --from=builder /app/dist ./dist

RUN mkdir -p /data
EXPOSE 3000

CMD ["node", "dist/server/index.js"]
