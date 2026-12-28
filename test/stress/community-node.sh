#!/bin/sh
# The "community" Kubo of the stress test: it publishes the test messages. No bootstrap peers and no routing: the
# load generator connects the provider to it.
set -eu
export IPFS_PATH=/data/ipfs
ipfs=/app/bin/ipfs

if [ ! -f "$IPFS_PATH/config" ]; then
  "$ipfs" init --profile server >/dev/null
fi
"$ipfs" bootstrap rm --all >/dev/null
"$ipfs" config Routing.Type none
# the server profile filters private addresses, which are the only ones on the test network
"$ipfs" config --json Swarm.AddrFilters null
"$ipfs" config Addresses.API /ip4/0.0.0.0/tcp/5001
"$ipfs" config Addresses.Gateway /ip4/127.0.0.1/tcp/8080
"$ipfs" config --json Addresses.Swarm '["/ip4/0.0.0.0/tcp/4001"]'
"$ipfs" config --json Pubsub.Enabled true

if [ "${STRESS_TRACE_PUBLISHER:-}" = true ]; then
  export GOLOG_LOG_LEVEL=error,pubsub=debug
fi
exec "$ipfs" daemon
