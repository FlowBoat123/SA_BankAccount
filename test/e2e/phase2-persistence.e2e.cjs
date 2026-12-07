// Phase 2 persistence tests: compiled use cases + PrismaUnitOfWork on a real PostgreSQL.
// Requires `npm run build` and DATABASE_URL pointing to a database whose name ends in _test.
// Run: node --test --test-concurrency=1 test/e2e/phase2-persistence.e2e.cjs
//
// Shared fixture (one user, three accounts with balance 100) is reset before every test.
// Each step adds its own tests below; keep cleanup restricted to this fixture.
require('reflect-metadata');
require('dotenv').config({ quiet: true });
const { before, after, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaUnitOfWork } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-unit-of-work');
const { TransferMoneyUseCase } = require('../../dist/modules/money-movement/application/use-cases/transfer-money.use-case');

const url = process.env.DATABASE_URL;
if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database ending in _test');
}
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const db = new Client({ connectionString: url });

const userId = randomUUID();
const ids = Array.from({ length: 3 }, () => randomUUID());
const numbers = ids.map((_, i) => `T${userId.slice(0, 8)}${i}`);
let uow;
let transfer;

/** A fresh transfer of 10 from account 0 to account 1 with a new key. */
const command = (overrides = {}) => ({
  sourceAccountId: ids[0],
  destinationAccountNumber: numbers[1],
  initiatedByUserId: userId,
  amount: '10',
  idempotencyKey: randomUUID(),
  ...overrides,
});
const balances = async () => (await db.query(
  'SELECT id, current_balance::text AS balance FROM bank_accounts WHERE id = ANY($1::text[]) ORDER BY id', [ids],
)).rows;
const balanceOf = async (index) => (await balances()).find((row) => row.id === ids[index]).balance;
const transferCount = () => prisma.transfer.count({ where: { initiatedByUserId: userId } });
const entryCount = () => prisma.financialTransaction.count({ where: { accountId: { in: ids } } });

/** Runs the real unit of work but lets a test replace context methods inside the transaction. */
const withContext = (patch) => ({ execute: (work) => uow.execute((ctx) => work(patch(ctx))) });

async function deleteFixtureRows() {
  await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1::text[])', [ids]);
  await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [userId]);
}

before(async () => {
  await db.connect();
  await prisma.$connect();
  await db.query(
    "INSERT INTO users (user_id, email, full_name, password_hash, updated_at) VALUES ($1, $2, 'Phase 2', 'unused', now())",
    [userId, `phase2-${userId}@example.test`],
  );
  for (let i = 0; i < ids.length; i++) {
    await db.query(
      `INSERT INTO bank_accounts (id, user_id, account_number, account_name, account_type, current_balance, updated_at)
       VALUES ($1, $2, $3, 'Phase 2', 'PAYMENT', 100, now())`,
      [ids[i], userId, numbers[i]],
    );
  }
  uow = new PrismaUnitOfWork(prisma);
  transfer = new TransferMoneyUseCase(uow);
});

beforeEach(async () => {
  await deleteFixtureRows();
  await db.query(
    "UPDATE bank_accounts SET current_balance = 100, status = 'ACTIVE', closed_at = NULL WHERE id = ANY($1::text[])", [ids],
  );
});

after(async () => {
  try {
    await deleteFixtureRows();
    await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM users WHERE user_id = $1', [userId]);
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

// ---------------------------------------------------------------------------
// Step 02: transfer replay, bounded retry and rollback
// ---------------------------------------------------------------------------

test('transfer: 20 simultaneous sends of one request create one transfer and two entries', async () => {
  const cmd = command();
  const results = await Promise.all(Array.from({ length: 20 }, () => transfer.execute(cmd)));
  assert.equal(results.filter((result) => !result.isReplay).length, 1);
  assert.equal(new Set(results.map((result) => result.transfer.id)).size, 1);
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);
  assert.equal(await balanceOf(0), '90');
  assert.equal(await balanceOf(1), '110');
});

test('transfer: same key with a changed amount, destination or description is rejected without writes', async () => {
  const cmd = command();
  await transfer.execute(cmd);
  const before = await balances();
  for (const change of [{ amount: '11' }, { destinationAccountNumber: numbers[2] }, { description: 'different' }]) {
    await assert.rejects(transfer.execute({ ...cmd, ...change }), (error) => error.errorCode === 'IDEMPOTENCY_KEY_REUSED');
  }
  assert.deepEqual(await balances(), before);
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);
});

test('transfer: concurrent same key with different payloads gives one creation and one conflict', async () => {
  const cmd = command();
  const results = await Promise.allSettled([transfer.execute(cmd), transfer.execute({ ...cmd, amount: '11' })]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.find((result) => result.status === 'rejected').reason.errorCode, 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);
});

test('transfer: 40 concurrent crossed transfers A->B and B->A finish and conserve money', async () => {
  const crossed = Array.from({ length: 40 }, (_, i) => transfer.execute(command(i % 2
    ? { sourceAccountId: ids[1], destinationAccountNumber: numbers[0], amount: '1' }
    : { amount: '1' })));
  await Promise.all(crossed);
  assert.equal(await balanceOf(0), '100');
  assert.equal(await balanceOf(1), '100');
  assert.equal(await transferCount(), 40);
  assert.equal(await entryCount(), 80);
});

test('transfer: a failure after the ledger insert rolls back balances, transfer and entries', async () => {
  const before = await balances();
  const failing = withContext((ctx) => ({
    ...ctx,
    transactions: {
      ...ctx.transactions,
      createMany: async (entries) => {
        await ctx.transactions.createMany(entries);
        throw new Error('injected after ledger insert');
      },
    },
  }));
  await assert.rejects(new TransferMoneyUseCase(failing).execute(command()), /injected after ledger insert/);
  assert.deepEqual(await balances(), before);
  assert.equal(await transferCount(), 0);
  assert.equal(await entryCount(), 0);
});

test('transfer: a ledger constraint violation in the batch rolls back balances and transfer', async () => {
  const before = await balances();
  // Two DEBIT entries for one transfer violate uq_transfer_transaction_type.
  const duplicate = withContext((ctx) => ({
    ...ctx,
    transactions: { ...ctx.transactions, createMany: (entries) => ctx.transactions.createMany([entries[0], entries[0]]) },
  }));
  await assert.rejects(new TransferMoneyUseCase(duplicate).execute(command()), (error) => error.code === 'P2002');
  assert.deepEqual(await balances(), before);
  assert.equal(await transferCount(), 0);
  assert.equal(await entryCount(), 0);
});

test('transfer: updateBalances fails when an account is missing and nothing is written', async () => {
  const before = await balances();
  await assert.rejects(uow.execute((ctx) => ctx.accounts.updateBalances([
    { accountId: ids[0], balance: '1' },
    { accountId: randomUUID(), balance: '1' },
  ])), /Expected to update 2 accounts, updated 1/);
  assert.deepEqual(await balances(), before);
});

test('transfer: an expired transaction is rolled back, retried once, and moves money once', { timeout: 30000 }, async () => {
  let attempts = 0;
  const slowFirstAttempt = withContext((ctx) => {
    attempts++;
    const attempt = attempts;
    return {
      ...ctx,
      transactions: {
        ...ctx.transactions,
        createMany: async (entries) => {
          // Exceed Prisma's 5 s interactive transaction timeout after balances and transfer were written.
          if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 5150));
          await ctx.transactions.createMany(entries);
        },
      },
    };
  });
  const result = await new TransferMoneyUseCase(slowFirstAttempt).execute(command());
  assert.equal(attempts, 2);
  assert.equal(result.isReplay, false);
  assert.equal(await balanceOf(0), '90');
  assert.equal(await balanceOf(1), '110');
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);
});
