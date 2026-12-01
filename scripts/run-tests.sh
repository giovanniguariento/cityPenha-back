#!/usr/bin/env bash
# One-shot: sobe MariaDB de teste (local), aplica migrations e roda toda a suite Vitest.
# Em CI (CI=true) ou com SKIP_TEST_DOCKER=1, assume DB já disponível e só roda Vitest.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

COMPOSE_FILE="${ROOT_DIR}/docker-compose.test.yml"
SKIP_DOCKER="${SKIP_TEST_DOCKER:-}"
if [[ "${CI:-}" == "true" ]]; then
  SKIP_DOCKER=1
fi

if [[ "${SKIP_DOCKER}" != "1" ]]; then
  # Prefer the isolated test DB (compose maps host 3308 → 3306).
  # Existing shell env wins; otherwise override .env so we don't hit the WordPress/dev schema.
  export DATABASE_HOST="${DATABASE_HOST:-127.0.0.1}"
  export DATABASE_PORT="${DATABASE_PORT:-3308}"
  export DATABASE_USER="${DATABASE_USER:-citypenha}"
  export DATABASE_PASSWORD="${DATABASE_PASSWORD:-citypenha}"
  export TEST_DATABASE_NAME="${TEST_DATABASE_NAME:-citypenha_test}"
  export DATABASE_NAME="${TEST_DATABASE_NAME}"
  export TEST_DATABASE_URL="${TEST_DATABASE_URL:-mysql://${DATABASE_USER}:${DATABASE_PASSWORD}@${DATABASE_HOST}:${DATABASE_PORT}/${TEST_DATABASE_NAME}}"
  export DATABASE_URL="${TEST_DATABASE_URL}"

  echo "==> MariaDB test (docker compose)"
  docker compose -f "${COMPOSE_FILE}" up -d

  echo "==> Waiting for MariaDB on ${DATABASE_HOST}:${DATABASE_PORT}"
  for i in $(seq 1 90); do
    if docker compose -f "${COMPOSE_FILE}" exec -T db-test \
      healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1; then
      break
    fi
    sleep 2
    if [[ "$i" -eq 90 ]]; then
      echo "MariaDB did not become ready" >&2
      exit 1
    fi
  done
  sleep 1

  echo "==> Prepare test database (create + migrate)"
  npx tsx --env-file=.env scripts/prepare-test-db.ts
else
  echo "==> Skipping Docker/prepare (CI or SKIP_TEST_DOCKER=1)"
fi

if [[ "${TEST_COVERAGE:-}" == "1" ]]; then
  echo "==> Vitest (unit + integration + security) with coverage thresholds"
  npx vitest run --coverage
else
  echo "==> Vitest (unit + integration + security)"
  npx vitest run
fi

echo "==> Vitest (rate limits)"
npx vitest run --config vitest.rate-limits.config.ts

echo "==> Vitest (uploads: size limits, MIME, limiter ordering)"
npx vitest run --config vitest.uploads.config.ts

echo "==> Backend tests OK"
