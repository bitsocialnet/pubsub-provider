# Docker Guide

## Start

```sh
git clone https://github.com/bitsocialnet/pubsub-provider.git
cd pubsub-provider
docker compose pull
docker compose up -d
```

The published image already bundles Kubo. The default Compose file uses the pinned published image instead of rebuilding from local source.

Build locally only when you are developing the provider itself:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d
```

The Docker build installs Kubo ([pkcprotocol's build](https://github.com/pkcprotocol/kubo), through the npm package `@pkcprotocol/kubo`) and stores it in the image, so container restarts do not download anything.

The Compose setup publishes:

- HTTP proxy: host `80` to container `8000`
- Kubo swarm: host/container `4002` TCP and UDP

Use a different host HTTP port:

```sh
PUBSUB_PROVIDER_HTTP_PORT=8088 docker compose up -d
```

Use a different Kubo swarm port:

```sh
PUBSUB_PROVIDER_SWARM_PORT=4012 docker compose up -d
```

Keep the swarm port different from any local `bitsocial-seeder` daemon, which normally uses Kubo swarm `4001`.

## Startup Download Issues

If you see `downloading ipfs...`, `getaddrinfo EAI_AGAIN dist.ipfs.io`, or `ipfs version` prints a Kubo older than 0.43.2 (it prints `ipfs version 0.43.2` without the `-pkc.N` suffix; the `@pkcprotocol/kubo` package version below shows the fork release), the container is almost certainly still running an old local image or an old checkout. Force a recreate from the pinned published image:

```sh
git pull
docker compose down
docker compose pull
docker compose up -d --force-recreate
```

Check what is actually running:

```sh
docker inspect pubsub-provider --format 'image={{.Image}} restarts={{.RestartCount}}'
docker exec pubsub-provider /app/bin/ipfs version
docker exec pubsub-provider node -p "require('@pkcprotocol/kubo/package.json').version"
curl http://127.0.0.1/commit-hash
```

Source/local builds download Kubo from the [pkcprotocol/kubo GitHub releases](https://github.com/pkcprotocol/kubo/releases) during `npm ci`. That needs access to github.com, and the download is checked against its sha512.

## Logs

```sh
docker logs --follow pubsub-provider
```

## Stop

```sh
docker compose down
```

## Domain And TLS

Point your domain at the server and put a TLS reverse proxy in front of the HTTP proxy, or run the certbot helper scripts in `scripts/` after setting the required domain/email environment variables.

Pubsub fallback needs long-lived streaming responses. If you use Cloudflare or another CDN, make sure it does not buffer or time out pubsub subscription responses too aggressively.
