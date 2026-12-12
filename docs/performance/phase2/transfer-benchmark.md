# Transfer benchmark

Use Node 24, a dedicated PostgreSQL database whose name ends in `_test`, and a clean checkout of the revision to evaluate. Set `DATABASE_URL` to the test database URL.

```sh
npm ci
npx prisma generate
npx prisma migrate deploy
npm run build
npm run phase2:baseline
npm run phase2:transfer
npm run phase2:transfer:report
```

The benchmark builds the original source revision with the current lockfile and tests it against the same migrated PostgreSQL schema and Node version as the submission. It measures the default submission and an account-admission profile as two configurations of the same build.

Each virtual client sends one request at a time. The hot scenario shares a single pair of accounts. The spread scenario distributes requests across ten disjoint pairs as concurrency permits. Each profile gets a warm-up, then a fresh fixture for measurement. The order of the profiles rotates between rounds. Transfers use a distinct idempotency key per request. The benchmark checks that acknowledged requests exist, that each transfer has two matching ledger entries, and that final balances equal the opening balance plus the recorded changes.

Set `TRANSFER_ROUNDS`, `TRANSFER_SECONDS`, and `TRANSFER_CLIENTS` to change the defaults of 3 rounds, 10 seconds, and 10/50 clients. `TRANSFER_OUTPUT` defaults to `.phase2/transfers`. This directory receives `raw.json` with provenance, response counts, timings and PostgreSQL lock samples, and `summary.md` with the median results.

Use the HTTP 201 throughput when comparing profiles. A quick rejection can reduce the p95 for all requests while doing less work. The lock samples count sessions waiting for a PostgreSQL lock and represent a sampled measure of contention.
