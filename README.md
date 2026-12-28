# Bitsocial Pubsub Provider

Run a Bitsocial pubsub fallback provider with a bundled Kubo node.

Modern Bitsocial apps such as 5chan use pure p2p in the browser by default. This provider is still useful as an optional fallback for clients that disable browser p2p, need a non-p2p pubsub relay, or want a public gateway/provider bundle for compatibility.

## What It Runs

- a public HTTP proxy for pubsub, gateway, name-provider, and delegated routing routes
- a bundled Kubo node with pubsub enabled: [pkcprotocol's build of Kubo](https://github.com/pkcprotocol/kubo), the same one pkc-js uses, which also serves its RPC API over HTTP/2 (h2c)
- a delegated HTTP routing provider at `/routing/v1/providers`
- optional RPC proxies for the [BSIP-13 `.bso` registry](https://bsips.bitsocial.net/bsip-13) on Ethereum and for SNS on Solana

It includes the delegated HTTP routing compatibility endpoint that old provider clients used for provider lookup/provide requests. You can still run a dedicated tracker separately if you want that role split out.

## Ports

The defaults are chosen so this can run next to `bitsocial-seeder` on the same host.

| Purpose | Default | Notes |
| --- | ---: | --- |
| Public HTTP proxy | `8000` in the app, `80` in Docker Compose | Set `PUBSUB_PROVIDER_HTTP_PORT` for the host port in Compose. |
| Kubo swarm | `4002` TCP/UDP | Avoids the seeder's default Kubo swarm port `4001`. |
| Kubo API | `5001` local only | Used internally by the proxy. |
| Kubo gateway | `8080` local only | Used internally by the proxy. |

## Quick Start

The published Docker image includes the Kubo binary, so normal Docker users do not need to download Kubo during container startup.

```sh
git clone https://github.com/bitsocialnet/pubsub-provider.git
cd pubsub-provider
docker compose pull
docker compose up -d
```

The default Compose file runs the pinned published image. To build from local source instead:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build -d
```

Check logs:

```sh
docker logs --follow pubsub-provider
```

Test the proxy:

```sh
curl http://127.0.0.1/commit-hash
```

## Configuration

Useful environment overrides:

```sh
PUBSUB_PROVIDER_HTTP_PORT=80
PUBSUB_PROVIDER_SWARM_PORT=4002
PUBSUB_PROVIDER_PORTS=8000
KUBO_RPC_URL=http://127.0.0.1:5001/api/v0
IPFS_GATEWAY_URL=http://127.0.0.1:8080
HTTP_ROUTER_URLS=https://example-router.invalid
PUBSUB_PROVIDER_ROUTING_STORE_PATH=
BASIC_AUTH_USERNAME=
BASIC_AUTH_PASSWORD=
IPFS_GATEWAY_USE_SUBDOMAINS=false
SHUTDOWN_KEY=
ETH_PROVIDER_URL=
ETH_PROVIDER_URL_WS=
SOL_PROVIDER_URL=
```

Set `ETH_PROVIDER_URL` for HTTP or `ETH_PROVIDER_URL_WS` for WebSocket access to an Ethereum mainnet RPC. The proxy accepts direct `.bso` registry calls and Multicall3 `aggregate3` batches that target only that registry.

Kubo comes from the npm package [`@pkcprotocol/kubo`](https://www.npmjs.com/package/@pkcprotocol/kubo), pinned in `package.json`. `npm install` downloads the binary for your platform from the [pkcprotocol/kubo releases](https://github.com/pkcprotocol/kubo/releases) and checks its sha512. If that didn't happen, it's downloaded on first start. Builds exist for linux amd64, arm64 and riscv64, macOS, FreeBSD, OpenBSD and Windows; there are none for 32-bit ARM or x86. To use a Kubo binary of your own, set `KUBO_BINARY=/path/to/ipfs`.

The provider uses its configured HTTP routers and disables Kubo's DHT provide sweep on every startup. Set `HTTP_ROUTER_URLS` to append comma-separated endpoints.

When many clients publish at once, Kubo can return success and still drop messages from its peer queues. The proxy starts up to four `POST /api/v0/pubsub/pub` requests per 2 ms interval. It streams the bodies to Kubo and keeps up to 256 additional requests waiting in arrival order. If the queue is full or a request has waited a second, the proxy returns HTTP 503 with `Retry-After: 1` without forwarding that request. Subscriptions and preflight requests bypass this queue.

This reduces bursts from clients publishing through this proxy. Other peers control their own outbound queues. A successful publish still does not guarantee delivery.

The public gateway validates the requested file, including paths inside IPNS records. It accepts Bitsocial JSON up to 32 MiB and responds with 413 for larger files. Alternate block and archive formats return 406. The gateway reuses a validated IPNS root for up to 60 seconds and serves its checked IPFS path. Child paths are checked separately.

An existing Kubo repo is kept when the Kubo version changes: Kubo runs with `--migrate`, which upgrades the repo in place.

If you also run `bitsocial-seeder`, keep this provider on swarm port `4002` or another non-`4001` port.

## Upgrading

If you previously ran `latest`, force Compose to recreate the container from the pinned image:

```sh
git pull
docker compose down
docker compose pull
docker compose up -d --force-recreate
```

Verify the fixed image is running:

```sh
docker inspect pubsub-provider --format 'image={{.Image}} restarts={{.RestartCount}}'
docker exec pubsub-provider /app/bin/ipfs version
docker exec pubsub-provider node -p "require('@pkcprotocol/kubo/package.json').version"
curl http://127.0.0.1/commit-hash
```

`ipfs version` prints the upstream Kubo version without the fork's suffix (`ipfs version 0.43.2`); the `node -p` line prints the `@pkcprotocol/kubo` release, which should match the one pinned in `package.json` (`0.43.2-pkc.N`). If either is older, the container is still running an old local image or an old checkout.

## Local Development

Requires Node.js 24 or newer.

```sh
npm install
npm start -- [--ipfs-gateway-use-subdomains] [--shutdown-key <secret-key>]
```

Run the local proxy tests and Kubo configuration checks without a running provider or public peers with `npm run test:offline`.

Run the integration tests with a running provider:

```sh
npm test
```

## Stress Test

`npm run stress` builds the image and load-tests it in Docker, isolated from the public network. It starts two Kubo nodes on a private Docker network with no bootstrap peers: the provider under test, capped at 4 CPUs and 8 GB like a production host, and a "community" Kubo that publishes. It runs two scenarios, each on a fresh stack:

- `users`: 10,000 separate HTTP/1.1 connections, each subscribed to one of 500 topics. A few hot topics get hundreds of subscribers (Zipf distribution).
- `clients`: 10 clients of `@pkcprotocol/kubo-rpc-client`, as pkc-js uses it, each subscribed to the same 1,000 topics.

Each scenario runs for 30 minutes. Every topic gets a 1 KB message every 5 seconds, and 5% of the subscriptions leave and come back every minute. A scenario passes when:
- every subscribe resolves, p99 under 5 s
- no message is lost
- delivery p99 is under 1 s
- Kubo never restarts
- provider memory (proxy + Kubo) grows less than 10% over the last 20 minutes

Reports (JSON, with metrics sampled every 10 s) and provider logs go to `test/stress/results/`. The JSON includes the peak number of publish attempts in a fixed 10 ms window. For up to 128 publishes with missing deliveries it records the topic, sequence, timing, expected and missing counts, and up to ten affected subscription IDs. All missed deliveries count toward failure, including those outside the sample.

To investigate drops, enable publisher tracing on a full workflow run or set `STRESS_TRACE_PUBLISHER=true` locally. The filtered community log includes a sample validation, queue drops and validations taking at least 100 ms. If the runner warns that the publisher trace is incomplete, check the log format before interpreting a lack of stalls. Use a separate run without debug logging for a release decision.

To distinguish stalls in the load generator from drops in Kubo, run a separate
comparison with paced publishing (`STRESS_PACE_PUBLISHER=true` or the full
workflow's diagnostic option). A pause can align many independent topic timers
and repeat that burst on later cycles. The comparison uses a single clock and
catches up at up to twice the configured rate. Its report records planned and
sent counts. Missing the schedule by more than one second invalidates the run.
This option leaves the release workload and pass criteria unchanged. Use the
default timers with tracing **and** pacing off for the release decision.

Change the load with the `STRESS_*` variables in `test/stress/loadgen.js` and `test/stress/run.sh`, for example:

```sh
STRESS_SCENARIOS=users STRESS_USERS=20000 STRESS_PROVIDER_CPUS=2 npm run stress
```

`npm run stress:smoke` runs 1,000 subscriptions for 2 minutes per scenario. CI runs it on every pull request. The memory criterion is skipped when less than 10 minutes of the run come after the ramp.

Before deploying a new Kubo build, open **Actions → Stress smoke test → Run workflow**, select the release candidate branch and enable **Run both 30-minute release scenarios**. Check the commit SHA and both JSON reports in the `stress-full-results` artifact. Require both scenarios to pass at the default load, including zero lost messages. Leaving the option unchecked runs the usual short smoke test.

The provider's own pubsub and Kubo metrics are served at `/metrics`, under `bitsocial_pubsub_provider_`:
- `pubsub_subscriptions_active` and `pubsub_subscribe_duration_seconds`
- `pubsub_subscriptions_ended_total` by reason
- `kubo_requests_open`: requests from the proxy to Kubo that are still open
- `kubo_healthcheck_failures_total`, `kubo_healthcheck_kills_total` and `kubo_exits_total`

## Cloudflare Note

Pubsub subscriptions use long-lived HTTP connections. Cloudflare can time out those keepalive connections unless response buffering/streaming behavior is configured appropriately. If pubsub fallback is the reason you run this provider, prefer direct DNS or infrastructure that supports long-lived streaming responses.

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
