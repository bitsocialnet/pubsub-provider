#!/usr/bin/env bash
# Runs the stress test: builds this repo's image, then for each scenario starts a fresh stack (provider + community
# Kubo, see docker-compose.yml), runs the load generator against it and saves its report and the provider's log in
# test/stress/results/. Exits non-zero if any scenario fails its criteria.
#
# Settings (environment): STRESS_SCENARIOS (default "users clients"), STRESS_LABEL (default the commit), and the
# STRESS_* load settings read by loadgen.js. STRESS_PROVIDER_CPUS / STRESS_PROVIDER_MEMORY cap the provider (4 / 8g).
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -d ../../node_modules/undici ] || [ ! -d ../../node_modules/@pkcprotocol/kubo-rpc-client ]; then
  echo "run 'npm ci' first: the load generator uses the repo's node_modules" >&2
  exit 2
fi

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-pubsub-provider-stress}"
export HOST_UID="$(id -u)" HOST_GID="$(id -g)"
export STRESS_LABEL="${STRESS_LABEL:-$(git rev-parse --short HEAD 2>/dev/null || echo local)}"
scenarios="${STRESS_SCENARIOS:-users clients}"

compose() { docker compose -f docker-compose.yml "$@"; }
cleanup() { compose --profile loadgen down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

mkdir -p results
compose build provider

status=0
for scenario in $scenarios; do
  echo "=== scenario ${scenario} (${STRESS_LABEL})"
  cleanup
  compose up -d provider community
  if ! STRESS_SCENARIO="$scenario" compose --profile loadgen run --rm loadgen; then
    status=1
  fi
  compose logs --no-color provider > "results/${STRESS_LABEL}-${scenario}-provider.log" 2>&1 || true
  if [ "${STRESS_TRACE_PUBLISHER:-}" = true ]; then
    # Keep one validation line to confirm tracing worked, plus drops and stalls.
    if ! compose logs --no-color community 2>&1 | awk '
      /dropping message|throttled|punted|queue full/ {print; next}
      /validation done/ {
        if (!/duration=[0-9]/) unknown = 1
        if (!seen++ || /duration=([0-9][0-9][0-9]+(\.[0-9]+)?ms|([0-9]+h)?([0-9]+m)?[0-9]+(\.[0-9]+)?s)( |$)/) print
      }
      END {if (!seen || unknown) exit 1}
    ' > "results/${STRESS_LABEL}-${scenario}-community.log"; then
      echo "Warning: incomplete publisher trace for $scenario" >&2
    fi
  fi
done
exit "$status"
