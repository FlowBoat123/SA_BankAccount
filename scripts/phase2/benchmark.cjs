// Reproducible deep-history benchmark. Uses dedicated *_test DB; never truncates other data.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

const root = path.resolve(__dirname, '../..');
const databaseUrl = process.env.PHASE2_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl || !decodeURIComponent(new URL(databaseUrl).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Set PHASE2_DATABASE_URL to a dedicated *_test DB');
}

const rounds = Number(process.env.ROUNDS || 3);
const seconds = Number(process.env.DURATION || 10);
const historySize = Number(process.env.HISTORY_SIZE || 300000);
assert.ok(Number.isInteger(historySize) && historySize >= 100, 'HISTORY_SIZE must be an integer >= 100');

const baseline = path.resolve(root, process.env.BASELINE_DIST || '.phase2/baseline-dist');
const output = path.resolve(root, process.env.OUTPUT || 'docs/performance/phase2/results');
const secret = 'phase2-benchmark-only-secret';
const db = new Client({ connectionString: databaseUrl });

const runId = randomUUID();
const user = randomUUID();
const token = jwt.sign({ sub: user, email: `p2-${runId}@example.test` }, secret, { expiresIn: '2h' });
const histories = [];
const results = [];
let child;
let logs = '';

async function start(dist, port) {
  logs = '';
  child = spawn(process.execPath, [path.join(dist, 'main.js')], {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      PORT: String(port),
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: secret,
      JWT_ACCESS_TTL: '2h',
      BCRYPT_ROUNDS: '12',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      logs = (logs + chunk).slice(-6000);
    });
  }
  for (let n = 0; n < 150; n++) {
    if (child.exitCode !== null) throw new Error(logs);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/v1/accounts`)).status === 401) return;
    } catch {
      // Wait for server startup.
    }
    await new Promise((ok) => setTimeout(ok, 100));
  }
  throw new Error('Startup timeout: ' + logs);
}

async function stop() {
  if (child && child.exitCode === null) {
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
  child = null;
}

async function seed() {
  await db.query(
    'INSERT INTO users(user_id, email, full_name, password_hash, updated_at) VALUES($1, $2, $3, $4, now())',
    [user, `p2-${runId}@example.test`, 'Phase 2 benchmark', 'not-a-login-fixture'],
  );

  for (const size of [...new Set([10000, historySize])].sort((a, b) => a - b)) {
    const id = randomUUID();
    await db.query(
      `INSERT INTO bank_accounts(id, user_id, account_number, account_name, account_type, updated_at)
       VALUES($1, $2, $3, 'History benchmark', 'PAYMENT', now())`,
      [id, user, `H${size}${runId.slice(0, 8)}`],
    );
    await db.query(
      `INSERT INTO financial_transactions(id, account_id, transaction_type, reference_type, amount, balance_after, created_at)
       SELECT gen_random_uuid()::text, $1, 'CREDIT', 'CASH_DEPOSIT', 1, n,
         timestamptz '2026-01-01 00:00:00+00' + n * interval '1 millisecond'
       FROM generate_series(1, $2::int) n`,
      [id, size],
    );

    // Pick a deterministic 80%-depth page aligned to limit=20 so both OFFSET and cursor read the same 20 IDs.
    const offset = Math.floor((size * 0.8) / 20) * 20;
    const anchor = (
      await db.query(
        'SELECT id FROM financial_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 1',
        [id, offset - 1],
      )
    ).rows[0].id;
    const expected = (
      await db.query(
        'SELECT id FROM financial_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 20',
        [id, offset],
      )
    ).rows.map((r) => r.id);

    histories.push({ id, size, offset, page: offset / 20 + 1, anchor, expected });
  }

  await db.query('ANALYZE financial_transactions');
}

async function plans() {
  const h = histories.at(-1);
  const queries = {
    offset: [
      'SELECT * FROM financial_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 20',
      [h.id, h.offset],
    ],
    seek: [
      `SELECT * FROM financial_transactions
       WHERE account_id = $1
         AND (created_at, id) < (
           SELECT created_at, id FROM financial_transactions WHERE id = $2 AND account_id = $1
         )
       ORDER BY created_at DESC, id DESC LIMIT 21`,
      [h.id, h.anchor],
    ],
  };
  for (const [name, [sql, args]] of Object.entries(queries)) {
    const plan = await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + sql, args);
    fs.writeFileSync(path.join(output, `plan-${name}.json`), JSON.stringify(plan.rows, null, 2));
  }
}

async function load(base, scenario, duration) {
  const latencies = [];
  const errors = {};
  const startTime = performance.now();
  const deadline = startTime + duration * 1000;
  let successes = 0;

  await Promise.all(
    Array.from({ length: scenario.clients }, async () => {
      while (performance.now() < deadline) {
        const request = scenario.request();
        const t = performance.now();
        try {
          const res = await fetch(base + request.path, {
            method: 'GET',
            signal: AbortSignal.timeout(45000),
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          });
          const body = await res.json();
          if (res.status !== 200 || body.success !== true) {
            throw new Error(`${res.status}:${body.error?.code}`);
          }
          assert.deepEqual(
            (body.data.items || body.data).map((r) => r.id),
            scenario.expected,
          );
          successes++;
        } catch (error) {
          const key = error.message.slice(0, 150);
          errors[key] = (errors[key] || 0) + 1;
        }
        latencies.push(performance.now() - t);
      }
    }),
  );

  const elapsed = (performance.now() - startTime) / 1000;
  latencies.sort((a, b) => a - b);
  const percentile = (p) =>
    latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * p) - 1)] : null;

  return {
    seconds: elapsed,
    requests: latencies.length,
    successes,
    errors,
    successRps: successes / elapsed,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}

async function cleanup() {
  await db.query(
    'DELETE FROM financial_transactions WHERE account_id IN (SELECT id FROM bank_accounts WHERE user_id = $1)',
    [user],
  );
  await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [user]);
  await db.query('DELETE FROM users WHERE user_id = $1', [user]);
  await db.end();
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  await db.connect();
  try {
    await seed();
    await plans();

    const serverInfo = (await db.query('SELECT version()')).rows[0].version;
    fs.writeFileSync(
      path.join(output, 'environment.json'),
      JSON.stringify(
        {
          runId,
          timestamp: new Date().toISOString(),
          platform: os.platform(),
          release: os.release(),
          cpu: os.cpus()[0].model,
          logicalCpus: os.cpus().length,
          ramBytes: os.totalmem(),
          node: process.version,
          postgres: serverInfo,
          location: process.env.MEASUREMENT_ENVIRONMENT || 'local',
          baselineCommit: 'c347c921d77ba533cfacd8e180feccef720be013',
          improvedCommit:
            process.env.BENCHMARK_FINAL_COMMIT ||
            execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
          rounds,
          seconds,
          historySizes: histories.map((h) => h.size),
          clientTimeoutMs: 45000,
          protocol:
            'Closed-loop HTTP, 5 concurrent clients, zero think time, 2s warm-up, no login traffic; DB/generator/API share host. Feed omits exact total while legacy includes it.',
        },
        null,
        2,
      ),
    );

    for (let round = 1; round <= rounds; round++) {
      const variants = process.env.VARIANTS
        ? process.env.VARIANTS.split(',')
        : round % 2
          ? ['baseline', 'improved']
          : ['improved', 'baseline'];

      for (const variant of variants) {
        const port = 3317;
        await start(variant === 'baseline' ? baseline : path.join(root, 'dist'), port);
        try {
          for (const h of histories) {
            const scenario = {
              name: `history_${h.size}_deep`,
              clients: 5,
              expected: h.expected,
              request: () => ({
                path:
                  variant === 'baseline'
                    ? `/accounts/${h.id}/transactions?page=${h.page}&limit=20`
                    : `/accounts/${h.id}/transactions/feed?cursor=${h.anchor}&limit=20`,
              }),
            };

            await load(`http://127.0.0.1:${port}/api/v1`, scenario, 2);
            const metrics = await load(`http://127.0.0.1:${port}/api/v1`, scenario, seconds);
            const row = { round, variant, scenario: scenario.name, clients: scenario.clients, ...metrics };
            results.push(row);
            fs.writeFileSync(path.join(output, 'runs.json'), JSON.stringify(results, null, 2));
            if (Object.keys(row.errors).length) {
              fs.writeFileSync(path.join(output, `failure-${round}-${variant}-${scenario.name}.log`), logs);
            }
            console.log(
              JSON.stringify({ round, variant, scenario: scenario.name, rps: row.successRps, p95: row.p95, errors: row.errors }),
            );
            assert.ok(row.successes > 0, 'No successful operations in this scenario');
          }
        } finally {
          await stop();
        }
      }
    }
  } finally {
    await stop();
    await cleanup();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { baseline, db, histories, output, results, root, rounds, seconds, secret, token, seed, plans, load, cleanup };
