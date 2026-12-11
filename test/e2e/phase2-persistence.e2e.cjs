require('reflect-metadata');
require('dotenv').config({ quiet: true });
const { before, after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaTransactionQuery } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-transaction-query');
const { GetTransactionFeedUseCase } = require('../../dist/modules/money-movement/application/use-cases/get-transaction-feed.use-case');

const url = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Dedicated *_test database required');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const db = new Client({ connectionString: url });
const userId = randomUUID();
const stranger = randomUUID();
const ids = Array.from({ length: 2 }, () => randomUUID());
const numbers = ids.map((_, i) => `P2${userId.slice(0, 8)}${i}`);
let feed;

before(async () => {
  await db.connect();
  await prisma.$connect();
  await db.query(
    "INSERT INTO users(user_id, email, full_name, password_hash, updated_at) VALUES($1, $2, 'P2', 'unused', now())",
    [userId, `phase2-${userId}@example.test`],
  );
  for (let i = 0; i < ids.length; i++) {
    await db.query(
      "INSERT INTO bank_accounts(id, user_id, account_number, account_name, account_type, current_balance, updated_at) VALUES($1, $2, $3, 'P2', 'PAYMENT', 100, now())",
      [ids[i], userId, numbers[i]],
    );
  }
  feed = new GetTransactionFeedUseCase(new PrismaTransactionQuery(prisma));
});

beforeEach(async () => {
  await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1::text[])', [ids]);
  await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [userId]);
  await db.query("UPDATE bank_accounts SET current_balance = 100, status = 'ACTIVE', closed_at = NULL WHERE id = ANY($1::text[])", [ids]);
});

after(async () => {
  await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1::text[])', [ids]);
  await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [userId]);
  await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM users WHERE user_id = $1', [userId]);
  await prisma.$disconnect();
  await db.end();
});

async function seedHistory() {
  // Integer division (n/2) creates pairs with identical timestamps (testing id tie-breaker),
  // while adjacent pairs differ by 1 microsecond (collapsing to the same JS millisecond).
  await db.query(
    `INSERT INTO financial_transactions(id, account_id, transaction_type, reference_type, amount, balance_after, created_at)
     SELECT gen_random_uuid()::text, $1,
       CASE WHEN n % 2 = 0 THEN 'DEBIT'::"TransactionType" ELSE 'CREDIT'::"TransactionType" END,
       CASE WHEN n % 2 = 0 THEN 'CASH_WITHDRAWAL'::"ReferenceType" ELSE 'CASH_DEPOSIT'::"ReferenceType" END,
       1, 100,
       timestamptz '2026-01-01 00:00:00.000123+00' + (n / 2) * interval '1 microsecond'
     FROM generate_series(1, 9) n`,
    [ids[0]],
  );
}

test('cursor visits every row once: tied timestamps and microseconds, final page and empty history', async () => {
  await seedHistory();
  let cursor;
  const seen = [];
  do {
    const page = await feed.execute({ accountId: ids[0], userId, limit: 2, cursor });
    seen.push(...page.items.map((t) => t.id));
    cursor = page.nextCursor;
    assert.equal(page.hasMore, cursor !== null);
  } while (cursor);

  const expected = (
    await db.query(
      'SELECT id FROM financial_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC',
      [ids[0]],
    )
  ).rows.map((r) => r.id);

  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, 9);

  assert.deepEqual(await feed.execute({ accountId: ids[1], userId, limit: 2 }), {
    items: [],
    hasMore: false,
    nextCursor: null,
  });
});

test('cursor enforces ownership, account/filter scope and valid date interval', async () => {
  await seedHistory();
  const first = await feed.execute({ accountId: ids[0], userId, limit: 2, type: 'CREDIT' });
  const next = await feed.execute({
    accountId: ids[0],
    userId,
    limit: 2,
    type: 'CREDIT',
    cursor: first.nextCursor,
  });
  assert.ok(next.items.every((t) => t.transactionType === 'CREDIT'));

  await assert.rejects(
    feed.execute({ accountId: ids[0], userId: stranger, limit: 2 }),
    (e) => e.errorCode === 'ACCOUNT_NOT_FOUND',
  );
  await assert.rejects(
    feed.execute({ accountId: ids[1], userId, limit: 2, cursor: first.nextCursor }),
    (e) => e.errorCode === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    feed.execute({ accountId: ids[0], userId, limit: 2, type: 'DEBIT', cursor: first.nextCursor }),
    (e) => e.errorCode === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    feed.execute({
      accountId: ids[0],
      userId,
      limit: 2,
      from: new Date('2026-02-01'),
      cursor: first.nextCursor,
    }),
    (e) => e.errorCode === 'VALIDATION_ERROR',
  );
  await assert.rejects(
    feed.execute({
      accountId: ids[0],
      userId,
      limit: 2,
      from: new Date('2026-02-01'),
      to: new Date('2026-01-01'),
    }),
    (e) => e.errorCode === 'VALIDATION_ERROR',
  );

  const filtered = await feed.execute({
    accountId: ids[0],
    userId,
    limit: 20,
    from: new Date('2026-02-01'),
  });
  assert.deepEqual(filtered, { items: [], hasMore: false, nextCursor: null });
});

test('new latest entry between pages does not shift or duplicate the next page', async () => {
  await seedHistory();
  const first = await feed.execute({ accountId: ids[0], userId, limit: 3 });
  const expected = (
    await db.query(
      'SELECT id FROM financial_transactions WHERE account_id = $1 ORDER BY created_at DESC, id DESC OFFSET 3 LIMIT 3',
      [ids[0]],
    )
  ).rows.map((r) => r.id);

  await db.query(
    "INSERT INTO financial_transactions(id, account_id, transaction_type, reference_type, amount, balance_after) VALUES($1, $2, 'CREDIT', 'CASH_DEPOSIT', 1, 100)",
    [randomUUID(), ids[0]],
  );

  const next = await feed.execute({
    accountId: ids[0],
    userId,
    limit: 3,
    cursor: first.nextCursor,
  });
  assert.deepEqual(next.items.map((r) => r.id), expected);
});
