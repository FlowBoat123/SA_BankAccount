#!/usr/bin/env bash
set -euo pipefail

expected_commit="$1"
export KAGGLE_RESULTS="$(realpath -m "$2")"
cd "$(git rev-parse --show-toplevel)"
test "$(git rev-parse HEAD)" = "$expected_commit"
test -z "$(git status --porcelain --untracked-files=no)"
mkdir -p "$KAGGLE_RESULTS"

apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql-16 postgresql-client-16 nodejs npm
tools_dir="$(mktemp -d /tmp/bank-tools-XXXXXXXX)"
npm install --prefix "$tools_dir" --no-audit --no-fund node@24.11.1
export PATH="$tools_dir/node_modules/node/bin:$PATH"
test "$(node --version)" = v24.11.1

pgbin=/usr/lib/postgresql/16/bin
pgdata="$(mktemp -d /tmp/bank-pg-XXXXXXXX)"
chown postgres:postgres "$pgdata"
runuser -u postgres -- "$pgbin/initdb" -D "$pgdata" -A trust --encoding=UTF8 --locale=C
runuser -u postgres -- "$pgbin/pg_ctl" -D "$pgdata" -l "$pgdata/server.log" \
  -o "-h 127.0.0.1 -p 55432" -w start
trap 'runuser -u postgres -- "$pgbin/pg_ctl" -D "$pgdata" -m fast -w stop' EXIT
"$pgbin/createdb" -h 127.0.0.1 -p 55432 -U postgres bank_phase2_kaggle_test

export DATABASE_URL=postgresql://postgres@127.0.0.1:55432/bank_phase2_kaggle_test
unset PHASE2_DATABASE_URL
export JWT_ACCESS_SECRET=phase2-kaggle-only-secret
export PHASE2_VERIFY_OUTPUT="$KAGGLE_RESULTS/verification"
export TRANSFER_OUTPUT="$KAGGLE_RESULTS/transfers"
export TRANSFER_ROUNDS=3 TRANSFER_SECONDS=10 TRANSFER_CLIENTS=10,50
npm ci
npm run phase2:verify
npm run phase2:transfer:baseline
npm run phase2:transfer
npm run phase2:transfer:report
python scripts/phase2/plot-transfers.py "$TRANSFER_OUTPUT"
cat "$TRANSFER_OUTPUT/summary.md"
git rev-parse HEAD > "$KAGGLE_RESULTS/commit.txt"
