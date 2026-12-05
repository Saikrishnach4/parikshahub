# One image for every service, worker, simulator, the runner and the tests.
# Each container picks its process with `command:` in docker-compose.yml.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci --no-audit --no-fund
COPY tsconfig.json vitest.config.mts ./
COPY src ./src
COPY drizzle ./drizzle
COPY test ./test
COPY web ./web
RUN npx tsc -p tsconfig.json && cd web && npx vite build
ENV NODE_OPTIONS=--enable-source-maps
CMD ["node", "dist/services/gateway/main.js"]
