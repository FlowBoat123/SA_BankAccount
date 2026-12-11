// Reproducible deep-history benchmark. Uses dedicated *_test DB; never truncates other data.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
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

async function seed() {
  await db.query(
    'INSERT INTO users(user_id, email, full_name, password_hash, updated_at) VALUES($1, $2, $3, $4, now())',
    [user, `p2-${runId}@example.test`, 'Phase 2 benchmark', 'not-a-login-fixture'],
  );

  for (const size of [10000, historySize]) {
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
  await db.connect();
  try {
    await seed();
    console.log(
      'Seeded deep history targets:',
      histories.map((h) => ({ size: h.size, page: h.page, offset: h.offset, anchor: h.anchor })),
    );
  } finally {
    await cleanup();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { baseline, db, histories, output, root, rounds, seconds, secret, token, seed, cleanup };
