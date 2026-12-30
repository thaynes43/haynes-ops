#!/usr/bin/env bash
# Called by the candidate build after both images and the structural proof exist.
set -euo pipefail
umask 077
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-${RUNNER_TEMP:?}}"
scratch=$(mktemp -d "$XDG_RUNTIME_DIR/op1613.XXXXXXXX")
packet=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
base="$1"
candidate="$2"
network="op1613-${scratch##*.}"
postgres_image=docker.io/library/postgres:16-alpine@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93

docker network create --internal "$network" >/dev/null
docker pull "$postgres_image" >/dev/null
mkdir "$scratch/certs"
chmod 0755 "$scratch/certs"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=OP1613 throwaway' \
  -keyout "$scratch/certs/op1613-discovery.key" -out "$scratch/certs/op1613-discovery.crt" \
  >"$scratch/openssl-output" 2>&1
# Authentik runs as UID 1000. The outer scratch directory is private, and only
# the fixture subdirectory is mounted read-only in the disposable container.
chmod 0644 "$scratch/certs"/op1613-discovery.*

run_phase() {
  local phase="$1" image="$2" pg role_settings="" status
  pg=$(docker run -d --rm --network "$network" --network-alias postgres \
    --cpus 1 --memory 1g --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=512m \
    -e POSTGRES_PASSWORD=op1613-disposable-admin "$postgres_image" \
    -c logging_collector=on -c log_destination=stderr,csvlog -c log_directory=log \
    -c log_min_messages=warning -c log_min_error_statement=error \
    -c log_error_verbosity=default -c log_statement=none)
  trap 'docker stop "$pg" >/dev/null' RETURN
  for attempt in {1..60}; do
    if docker exec "$pg" pg_isready -h 127.0.0.1 -U postgres -d postgres >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
  if [[ "$phase" == candidate ]]; then
    role_settings="ALTER ROLE authentik IN DATABASE authentik SET log_min_messages = 'log';
ALTER ROLE authentik IN DATABASE authentik SET log_min_error_statement = 'panic';"
  fi
  docker exec -i "$pg" psql -U postgres -X -v ON_ERROR_STOP=1 \
    >"$scratch/$phase-role" 2>&1 <<SQL
CREATE ROLE authentik LOGIN PASSWORD 'op1613-disposable-application';
CREATE DATABASE authentik OWNER authentik;
$role_settings
SQL
  status=0
  docker run --rm --network "$network" --cpus 1 --memory 2g --user 1000:1000 \
    --entrypoint /ak-root/.venv/bin/python \
    -e DJANGO_SETTINGS_MODULE=authentik.root.settings \
    -e AUTHENTIK_SECRET_KEY=op1613-disposable-django-signing-key-only \
    -e AUTHENTIK_ERROR_REPORTING__ENABLED=false -e AUTHENTIK_DEBUG=false \
    -e AUTHENTIK_LOG_LEVEL=info -e AUTHENTIK_POSTGRESQL__HOST=postgres \
    -e AUTHENTIK_POSTGRESQL__NAME=authentik -e AUTHENTIK_POSTGRESQL__USER=authentik \
    -e AUTHENTIK_POSTGRESQL__PASSWORD=op1613-disposable-application \
    -e AUTHENTIK_POSTGRESQL__SSLMODE=disable \
    --mount "type=bind,source=$packet,target=/packet,readonly" \
    --mount "type=bind,source=$scratch/certs,target=/proof-certs,readonly" \
    "$image" -I -B /packet/test_log_secrets.py "$phase" >"$scratch/$phase-app" 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then
    # Print only the explicit fixture failure envelope, without raw logs.
    sed -nE '/^OP1613 proof failed in [A-Za-z0-9 -]+: [A-Za-z0-9 _-]+$/p' "$scratch/$phase-app"
    echo "OP1613 $phase fixture failed (exit $status)"
    return 1
  fi
  status=0
  docker exec -i "$pg" psql -U postgres -X -v ON_ERROR_STOP=1 -f - \
    >"$scratch/$phase-control" 2>&1 <<'SQL' || status=$?
DO $$ BEGIN RAISE EXCEPTION 'op1613_non_authentik_error'; END $$;
SQL
  test "$status" -eq 3
  if [[ "$phase" == baseline ]]; then
    # PostgreSQL 16 still writes row details to CSV with TERSE. Use a second
    # synthetic row to demonstrate that suppressing STATEMENT is insufficient.
    docker exec -i "$pg" psql -U postgres -X -v ON_ERROR_STOP=1 \
      >"$scratch/$phase-terse-settings" 2>&1 <<'SQL'
ALTER ROLE authentik IN DATABASE authentik SET log_min_error_statement = 'panic';
ALTER ROLE authentik IN DATABASE authentik SET log_error_verbosity = 'terse';
SQL
    status=0
    docker exec -i -e PGPASSWORD=op1613-disposable-application "$pg" \
      psql -h 127.0.0.1 -U authentik -d authentik -X -v ON_ERROR_STOP=1 -f - \
      >"$scratch/$phase-terse-control" 2>&1 <<'SQL' || status=$?
CREATE TEMP TABLE op1613_terse_probe (value text CONSTRAINT op1613_terse_detail_control CHECK (false));
INSERT INTO op1613_terse_probe VALUES ('op1613-disposable-csv-row-marker');
SQL
    test "$status" -eq 3
  fi
  docker logs "$pg" >"$scratch/$phase-pg-stderr" 2>&1
  docker exec "$pg" sh -c 'cat "$PGDATA"/log/*.log' >>"$scratch/$phase-pg-stderr" 2>&1
  docker exec "$pg" sh -c 'cat "$PGDATA"/log/*.csv' >"$scratch/$phase-pg-csv" 2>&1
  python3 -B "$packet/compare_log_secrets.py" "$phase" "$scratch/$phase-app" \
    "$scratch/$phase-pg-stderr" "$scratch/$phase-pg-csv" "$scratch/certs/op1613-discovery.key"
  docker stop "$pg" >/dev/null
  trap - RETURN
}

run_phase baseline "$base"
run_phase candidate "$candidate"
