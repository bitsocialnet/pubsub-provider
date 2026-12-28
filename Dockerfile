# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS deps

WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# npm ci installs Kubo too: @pkcprotocol/kubo downloads pkcprotocol's build for this platform and checks its sha512.
# path() downloads it if the install script did not run, and the version check fails the build without a working binary
RUN npm ci --omit=dev \
  && node -e "require('@pkcprotocol/kubo').path()" \
  && "$(node -p "require('@pkcprotocol/kubo').path()")" version \
  && npm cache clean --force

FROM node:24-bookworm-slim AS runtime

ARG VCS_REF=development

WORKDIR /app
ENV NODE_ENV=production \
  PUBSUB_PROVIDER_HOST=0.0.0.0 \
  PUBSUB_PROVIDER_PORTS=8000 \
  PUBSUB_PROVIDER_SWARM_PORT=4002 \
  KUBO_RPC_URL=http://127.0.0.1:5001/api/v0 \
  IPFS_GATEWAY_URL=http://127.0.0.1:8080 \
  IPFS_GATEWAY_USE_SUBDOMAINS=false \
  IPFS_PATH=/data/ipfs \
  PUBSUB_PROVIDER_COMMIT_HASH=${VCS_REF}

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tini \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data /app/bin \
  && chown -R node:node /data /app

COPY --chown=node:node --from=deps /app/node_modules ./node_modules
COPY --chown=node:node . .
# bin/ipfs for 'docker exec <container> /app/bin/ipfs ...'
RUN ln -s ../node_modules/@pkcprotocol/kubo/kubo/ipfs ./bin/ipfs

VOLUME ["/data"]
USER node

ENTRYPOINT ["tini", "--"]
CMD ["node", "src/start.js"]
