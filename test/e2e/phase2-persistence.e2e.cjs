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
const { performance } = require('node:perf_hooks');
const { mkdir, writeFile } = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { Client } = require('pg');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { PrismaUnitOfWork } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-unit-of-work');
const { TransferMoneyUseCase } = require('../../dist/modules/money-movement/application/use-cases/transfer-money.use-case');
const { DepositMoneyUseCase } = require('../../dist/modules/money-movement/application/use-cases/deposit-money.use-case');
const { WithdrawMoneyUseCase } = require('../../dist/modules/money-movement/application/use-cases/withdraw-money.use-case');
const { MoneyMovementTelemetry } = require('../../dist/common/observability/money-movement-telemetry');

const { PrismaTransactionQuery } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-transaction-query');
const { GetTransactionFeedUseCase } = require('../../dist/modules/money-movement/application/use-cases/get-transaction-feed.use-case');

const url = process.env.DATABASE_URL;
if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database ending in _test');
}
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const db = new Client({ connectionString: url });

const feed = new GetTransactionFeedUseCase(new PrismaTransactionQuery(prisma));
const userId = randomUUID();
const stranger = randomUUID();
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
const cashCommand = (overrides = {}) => ({
  accountId: ids[0],
  userId,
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
const cashKeyCount = (accountId, idempotencyKey) =>
  prisma.financialTransaction.count({ where: { accountId, idempotencyKey } });

/** Runs the real unit of work but lets a test replace context methods inside the transaction. */
const withContext = (patch, transactionUow = uow) => ({
  execute: (work) => transactionUow.execute((ctx) => work(patch(ctx))),
});

/** Apply test-local limits while retaining real Prisma transactions and queries. */
const unitOfWorkWithLimits = (options, telemetry) => new PrismaUnitOfWork({
  $transaction: (work) => prisma.$transaction(work, options),
}, telemetry);

async function recordTelemetry(name, telemetry, context, details = {}) {
  const snapshot = telemetry.snapshot();
  const version = (await db.query('SHOW server_version')).rows[0].server_version;
  const report = {
    scenario: name, purpose: 'controlled telemetry verification', capturedAt: new Date().toISOString(),
    nodeVersion: process.version, postgresVersion: version, details, ...snapshot,
  };
  context.diagnostic(JSON.stringify(report));
  if (process.env.PHASE2_TELEMETRY_OUTPUT) {
    const directory = resolve(process.env.PHASE2_TELEMETRY_OUTPUT);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${name}.json`), JSON.stringify(report, null, 2) + '\n');
  }
  return snapshot;
}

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

async function resetFixture() {
  await deleteFixtureRows();
  await db.query(
    "UPDATE bank_accounts SET current_balance = 100, status = 'ACTIVE', closed_at = NULL WHERE id = ANY($1::text[])", [ids],
  );
}

beforeEach(resetFixture);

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

// ---------------------------------------------------------------------------
// Step 05.3: cash key scope, length validation and PostgreSQL constraints
// ---------------------------------------------------------------------------

for (const [name, UseCase, expectedBalance, secondBalance] of [
  ['deposit', DepositMoneyUseCase, '110', '111'],
  ['withdrawal', WithdrawMoneyUseCase, '90', '89'],
]) {
  test(`cash ${name}: one key identifies independent requests on different accounts`, async () => {
    const cash = new UseCase(uow);
    const firstCommand = cashCommand({ description: 'first account request' });
    const secondCommand = {
      ...firstCommand, accountId: ids[1], amount: '11', description: 'second account request',
    };
    const first = await cash.executeWithResult(firstCommand);
    const second = await cash.executeWithResult(secondCommand);
    assert.equal(first.isReplay, false);
    assert.equal(second.isReplay, false);
    assert.notEqual(first.transaction.id, second.transaction.id);
    assert.equal(await balanceOf(0), expectedBalance);
    assert.equal(await balanceOf(1), secondBalance);
    assert.equal(await balanceOf(2), '100');
    assert.equal(await entryCount(), 2);

    const stored = await db.query(
      'SELECT account_id AS "accountId", idempotency_key AS key FROM financial_transactions WHERE idempotency_key = $1 AND account_id = ANY($2::text[]) ORDER BY account_id',
      [firstCommand.idempotencyKey, ids],
    );
    assert.equal(stored.rows.length, 2);
    assert.deepEqual(stored.rows.map(row => row.accountId).sort(), [ids[0], ids[1]].sort());
    assert.ok(stored.rows.every(row => row.key === firstCommand.idempotencyKey));

    const beforeReplay = await balances();
    for (const [cmd, original] of [[firstCommand, first], [secondCommand, second]]) {
      assert.deepEqual(await cash.executeWithResult(cmd), { transaction: original.transaction, isReplay: true });
      assert.equal(Object.hasOwn(original.transaction, 'idempotencyKey'), false);
    }
    assert.equal(await uow.execute(ctx =>
      ctx.transactions.findByAccountAndIdempotencyKey(ids[2], firstCommand.idempotencyKey)), null);
    assert.deepEqual(await balances(), beforeReplay);
    assert.equal(await entryCount(), 2);
  });

  for (const length of [16, 128]) {
    test(`cash ${name}: a trimmed ${length}-character key is stored exactly and can be replayed`, async () => {
      const cash = new UseCase(uow);
      const key = 'k'.repeat(length);
      const cmd = cashCommand({ idempotencyKey: key });
      const first = await cash.executeWithResult({ ...cmd, idempotencyKey: `  ${key}  ` });
      assert.equal(first.isReplay, false);
      assert.equal(first.transaction.balanceAfter, expectedBalance);
      assert.equal(Object.hasOwn(first.transaction, 'idempotencyKey'), false);

      const stored = await db.query(
        'SELECT idempotency_key AS key, char_length(idempotency_key) AS "keyLength" FROM financial_transactions WHERE id = $1',
        [first.transaction.id],
      );
      assert.deepEqual(stored.rows, [{ key, keyLength: length }]);
      const found = await uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(ids[0], key));
      assert.deepEqual(found, first.transaction);
      assert.equal(Object.hasOwn(found, 'idempotencyKey'), false);
      assert.deepEqual(await cash.executeWithResult(cmd), { transaction: first.transaction, isReplay: true });
      assert.equal(await balanceOf(0), expectedBalance);
      assert.equal(await entryCount(), 1);
    });
  }

  test(`cash ${name}: invalid supplied key lengths fail without changing balances or entries`, async () => {
    const cash = new UseCase(uow);
    const before = await balances();
    // Minimum length and trimming are application rules; VARCHAR enforces the
    // database maximum separately, as tested below using direct SQL.
    for (const idempotencyKey of ['', '   ', 'x'.repeat(15), `  ${'x'.repeat(15)}  `, 'x'.repeat(129)]) {
      await assert.rejects(cash.execute(cashCommand({ idempotencyKey })),
        error => error.errorCode === 'VALIDATION_ERROR' && error.httpStatus === 400);
      assert.deepEqual(await balances(), before);
      assert.equal(await entryCount(), 0);
    }
  });
}

test('cash: the database rejects duplicate account/key pairs across deposits and withdrawals without application locking', async () => {
  const deposit = new DepositMoneyUseCase(uow);
  const cmd = cashCommand();
  const original = await deposit.execute(cmd);
  const before = await balances();

  // Bypass both the account lock and replay lookup. Each attempted row has a
  // fresh ID and valid cash fields, so the account/key index must reject it.
  for (const [type, referenceType, balanceAfter] of [
    ['CREDIT', 'CASH_DEPOSIT', '120'],
    ['DEBIT', 'CASH_WITHDRAWAL', '100'],
  ]) {
    await assert.rejects(db.query(
      `INSERT INTO financial_transactions
       (id, account_id, transaction_type, reference_type, amount, balance_after, idempotency_key)
       VALUES ($1, $2, $3, $4, 10, $5, $6)`,
      [randomUUID(), ids[0], type, referenceType, balanceAfter, cmd.idempotencyKey],
    ), error => error.code === '23505' &&
      error.constraint === 'financial_transactions_account_id_idempotency_key_key');
    assert.deepEqual(await balances(), before);
    assert.equal(await entryCount(), 1);
  }
  assert.deepEqual(await deposit.executeWithResult(cmd), { transaction: original, isReplay: true });
  assert.deepEqual(await balances(), before);
  assert.equal(await entryCount(), 1);
});

test('cash: PostgreSQL rejects a key over VARCHAR(128) even when command validation is bypassed', async () => {
  const before = await balances();
  await assert.rejects(db.query(
    `INSERT INTO financial_transactions
     (id, account_id, transaction_type, reference_type, amount, balance_after, idempotency_key)
     VALUES ($1, $2, 'CREDIT', 'CASH_DEPOSIT', 10, 110, $3)`,
    [randomUUID(), ids[0], 'x'.repeat(129)],
  ), error => error.code === '22001');
  assert.deepEqual(await balances(), before);
  assert.equal(await entryCount(), 0);
});

test('cash: repeated unkeyed deposits and withdrawals keep NULL keys and remain separate movements', async () => {
  const deposit = new DepositMoneyUseCase(uow);
  const withdraw = new WithdrawMoneyUseCase(uow);
  const { idempotencyKey, ...legacy } = cashCommand();
  const before = await balances();
  const records = [];
  for (const cash of [deposit, deposit, withdraw, withdraw]) {
    const result = await cash.executeWithResult(legacy);
    assert.equal(result.isReplay, false);
    assert.equal(Object.hasOwn(result.transaction, 'idempotencyKey'), false);
    records.push(result.transaction);
  }
  assert.equal(new Set(records.map(record => record.id)).size, 4);
  assert.deepEqual(records.map(record => record.balanceAfter), ['110', '120', '110', '100']);
  const stored = await db.query(
    'SELECT idempotency_key AS key FROM financial_transactions WHERE account_id = $1', [ids[0]],
  );
  assert.equal(stored.rows.length, 4);
  assert.ok(stored.rows.every(row => row.key === null));
  assert.deepEqual(await balances(), before);
  assert.equal(await entryCount(), 4);
});

// ---------------------------------------------------------------------------
// Step 05.4: cash rollback, timeouts after insertion and mixed money writes
// ---------------------------------------------------------------------------

const CASH_TIMEOUT_MS = 1000;

for (const [name, UseCase, expectedBalance, secondBalance] of [
  ['deposit', DepositMoneyUseCase, '110', '120'],
  ['withdrawal', WithdrawMoneyUseCase, '90', '80'],
]) {
  test(`cash ${name}: a failure after ledger insertion rolls back the balance, entry and key`, async () => {
    const cmd = cashCommand();
    const before = await balances();
    let attempts = 0;
    let insertedId;
    const failing = withContext(ctx => {
      attempts++;
      return {
        ...ctx,
        transactions: {
          ...ctx.transactions,
          create: async input => {
            const record = await ctx.transactions.create(input);
            insertedId = record.id;
            throw new Error('injected cash failure after ledger insertion');
          },
        },
      };
    });

    await assert.rejects(new UseCase(failing).execute(cmd), /injected cash failure after ledger insertion/);
    assert.equal(attempts, 1, 'A generic application error must not be retried');
    assert.equal(typeof insertedId, 'string', 'The failure must occur after a real insert');
    assert.deepEqual(await balances(), before);
    assert.equal(await entryCount(), 0);
    assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), 0);
    assert.equal(await prisma.financialTransaction.findUnique({ where: { id: insertedId } }), null);
    assert.equal(await transferCount(), 0);

    const cash = new UseCase(uow);
    const posted = await cash.executeWithResult(cmd);
    assert.equal(posted.isReplay, false);
    assert.notEqual(posted.transaction.id, insertedId);
    assert.equal(await balanceOf(0), expectedBalance);
    assert.equal(await entryCount(), 1);
    assert.deepEqual(await cash.executeWithResult(cmd), { transaction: posted.transaction, isReplay: true });
    assert.equal(await balanceOf(0), expectedBalance);
    assert.equal(await entryCount(), 1);
  });

  test(`cash ${name}: a unique-key failure during ledger insertion rolls back the preceding balance update`, async () => {
    const cash = new UseCase(uow);
    const originalCommand = cashCommand();
    const original = await cash.execute(originalCommand);
    const cmd = cashCommand();
    const before = await balances();
    let attempts = 0;
    const duplicate = withContext(ctx => {
      attempts++;
      return {
        ...ctx,
        transactions: {
          ...ctx.transactions,
          // The use case has already updated the balance for this fresh key.
          // Force the real INSERT to collide with the earlier committed key.
          create: input => ctx.transactions.create({ ...input, idempotencyKey: originalCommand.idempotencyKey }),
        },
      };
    });

    await assert.rejects(new UseCase(duplicate).execute(cmd), error => error.code === 'P2002');
    assert.equal(attempts, 1, 'Constraint errors must not be retried');
    assert.deepEqual(await balances(), before);
    assert.equal(await entryCount(), 1);
    assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), 0);
    assert.equal(await cashKeyCount(originalCommand.accountId, originalCommand.idempotencyKey), 1);
    assert.deepEqual(await cash.execute(originalCommand), original);

    const posted = await cash.executeWithResult(cmd);
    assert.equal(posted.isReplay, false);
    assert.equal(await balanceOf(0), secondBalance);
    assert.equal(await entryCount(), 2);
    assert.deepEqual(await cash.executeWithResult(cmd), { transaction: posted.transaction, isReplay: true });
    assert.equal(await balanceOf(0), secondBalance);
    assert.equal(await entryCount(), 2);
  });

  test(`cash ${name}: timeout after ledger insertion rolls back before one retry commits exactly once`, { timeout: 30000 }, async () => {
    const cmd = cashCommand();
    const before = await balances();
    const insertedIds = [];
    let attempts = 0;
    const timed = unitOfWorkWithLimits({ timeout: CASH_TIMEOUT_MS, maxWait: 5000 });
    const delayed = withContext(ctx => {
      const attempt = ++attempts;
      return {
        ...ctx,
        transactions: {
          ...ctx.transactions,
          create: async input => {
            const record = await ctx.transactions.create(input);
            insertedIds.push(record.id);
            if (attempt === 1) {
              await new Promise(resolve => setTimeout(resolve, CASH_TIMEOUT_MS + 150));
              // Query the real expired transaction so Prisma reports P2028.
              await ctx.transactions.findByAccountAndIdempotencyKey(input.accountId, input.idempotencyKey);
            }
            return record;
          },
        },
      };
    }, timed);

    const posted = await new UseCase(delayed).executeWithResult(cmd);
    assert.equal(attempts, 2);
    assert.equal(insertedIds.length, 2, 'Both attempts must reach the real ledger insert');
    assert.notEqual(insertedIds[0], insertedIds[1]);
    assert.equal(posted.isReplay, false);
    assert.equal(posted.transaction.id, insertedIds[1]);
    assert.equal(await prisma.financialTransaction.findUnique({ where: { id: insertedIds[0] } }), null);
    assert.deepEqual(await balances(), before.map(row => ({
      ...row, balance: row.id === cmd.accountId ? expectedBalance : row.balance,
    })));
    assert.equal(await entryCount(), 1);
    assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), 1);
    assert.equal(await transferCount(), 0);
    assert.deepEqual(await new UseCase(uow).executeWithResult(cmd), { transaction: posted.transaction, isReplay: true });
    assert.equal(await balanceOf(0), expectedBalance);
    assert.equal(await entryCount(), 1);
  });

  test(`cash ${name}: two timeouts after ledger insertion return 503 and leave the key available`, { timeout: 30000 }, async () => {
    const cmd = cashCommand();
    const before = await balances();
    const insertedIds = [];
    let attempts = 0;
    const timed = unitOfWorkWithLimits({ timeout: CASH_TIMEOUT_MS, maxWait: 5000 });
    const alwaysExpired = withContext(ctx => {
      attempts++;
      return {
        ...ctx,
        transactions: {
          ...ctx.transactions,
          create: async input => {
            const record = await ctx.transactions.create(input);
            insertedIds.push(record.id);
            await new Promise(resolve => setTimeout(resolve, CASH_TIMEOUT_MS + 150));
            await ctx.transactions.findByAccountAndIdempotencyKey(input.accountId, input.idempotencyKey);
            return record;
          },
        },
      };
    }, timed);

    await assert.rejects(new UseCase(alwaysExpired).execute(cmd),
      error => error.errorCode === 'TRANSACTION_BUSY' && error.httpStatus === 503);
    assert.equal(attempts, 2);
    assert.equal(insertedIds.length, 2);
    assert.equal(new Set(insertedIds).size, 2);
    assert.equal(await prisma.financialTransaction.count({ where: { id: { in: insertedIds } } }), 0);
    assert.deepEqual(await balances(), before);
    assert.equal(await entryCount(), 0);
    assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), 0);
    assert.equal(await transferCount(), 0);

    const cash = new UseCase(uow);
    const posted = await cash.executeWithResult(cmd);
    assert.equal(posted.isReplay, false);
    assert.equal(insertedIds.includes(posted.transaction.id), false);
    assert.deepEqual(await cash.executeWithResult(cmd), { transaction: posted.transaction, isReplay: true });
    assert.equal(await balanceOf(0), expectedBalance);
    assert.equal(await entryCount(), 1);
  });
}

test('cash and cyclic transfers: concurrent original requests and replay reconcile every balance and ledger entry', { timeout: 45000 }, async () => {
  // Allow longer pool waits for this integrity scenario on a busy local CPU.
  const concurrentUow = unitOfWorkWithLimits({ maxWait: 10000, timeout: 10000 });
  const deposit = new DepositMoneyUseCase(concurrentUow);
  const withdraw = new WithdrawMoneyUseCase(concurrentUow);
  const mixedTransfer = new TransferMoneyUseCase(concurrentUow);
  const transferCommands = [];
  const cashCommands = [];
  const jobs = [];

  for (let i = 0; i < 12; i++) {
    const destinationId = ids[(i + 1) % 3];
    const transferCommand = command({
      sourceAccountId: ids[i % 3], destinationAccountNumber: numbers[(i + 1) % 3], amount: '1',
    });
    transferCommands.push({ cmd: transferCommand, destinationId });
    for (let copy = 0; copy < 2; copy++) {
      jobs.push({ kind: 'transfer', cmd: transferCommand, run: () => mixedTransfer.execute(transferCommand) });
    }
    if (i < 9) {
      for (const [cash, type, referenceType, amount] of [
        [deposit, 'CREDIT', 'CASH_DEPOSIT', '2'],
        [withdraw, 'DEBIT', 'CASH_WITHDRAWAL', '1'],
      ]) {
        const cmd = cashCommand({ accountId: ids[i % 3], amount });
        cashCommands.push({ cmd, type, referenceType });
        for (let copy = 0; copy < 2; copy++) {
          jobs.push({ kind: 'cash', cmd, run: () => cash.executeWithResult(cmd) });
        }
      }
    }
  }

  // Start all 60 callers without awaiting individual writes, and settle them
  // before assertions so a failed caller cannot short-circuit the other jobs.
  const settled = await Promise.allSettled(jobs.map(async job => ({
    kind: job.kind, cmd: job.cmd, result: await job.run(),
  })));
  const rejected = settled.filter(result => result.status === 'rejected');
  assert.equal(rejected.length, 0,
    rejected.map(result => result.reason?.stack || String(result.reason)).join('\n'));
  const results = settled.map(result => result.value);
  const transferResults = results.filter(result => result.kind === 'transfer');
  const cashResults = results.filter(result => result.kind === 'cash');
  assert.equal(transferResults.filter(result => !result.result.isReplay).length, transferCommands.length);
  assert.equal(transferResults.filter(result => result.result.isReplay).length, transferCommands.length);
  assert.equal(cashResults.filter(result => !result.result.isReplay).length, cashCommands.length);
  assert.equal(cashResults.filter(result => result.result.isReplay).length, cashCommands.length);

  const finalBalances = await balances();
  // Each account has four incoming/outgoing transfers and three cash pairs
  // (+2, -1). The expected net cash increase is 3 per account, not zero.
  assert.ok(finalBalances.every(row => row.balance === '103'));
  assert.equal(finalBalances.reduce((sum, row) => sum + BigInt(row.balance), 0n), 309n);
  assert.equal(await transferCount(), 12);
  assert.equal(await entryCount(), 42);
  const storedTransfers = (await db.query(
    `SELECT id, source_account_id AS "sourceAccountId", destination_account_id AS "destinationAccountId",
            amount::text, idempotency_key AS "idempotencyKey"
     FROM transfers WHERE initiated_by_user_id = $1`, [userId],
  )).rows;
  const entries = (await db.query(
    `SELECT id, account_id AS "accountId", transfer_id AS "transferId",
            transaction_type AS "transactionType", reference_type AS "referenceType",
            amount::text, balance_after::text AS "balanceAfter", idempotency_key AS "idempotencyKey"
     FROM financial_transactions WHERE account_id = ANY($1::text[])`, [ids],
  )).rows;
  assert.equal(storedTransfers.length, 12);
  assert.equal(entries.length, 42);
  assert.ok(entries.every(entry => BigInt(entry.balanceAfter) >= 0n));

  for (const { cmd, destinationId } of transferCommands) {
    const stored = storedTransfers.filter(row =>
      row.sourceAccountId === cmd.sourceAccountId && row.idempotencyKey === cmd.idempotencyKey);
    assert.equal(stored.length, 1);
    const record = stored[0];
    assert.equal(record.destinationAccountId, destinationId);
    assert.equal(record.amount, cmd.amount);
    const replies = transferResults.filter(reply => reply.cmd === cmd);
    assert.equal(replies.length, 2);
    assert.equal(replies.filter(reply => !reply.result.isReplay).length, 1);
    assert.ok(replies.every(reply => reply.result.transfer.id === record.id));
    const pair = entries.filter(entry => entry.transferId === record.id);
    assert.equal(pair.length, 2);
    assert.equal(pair.filter(entry => entry.accountId === cmd.sourceAccountId &&
      entry.transactionType === 'DEBIT' && entry.referenceType === 'TRANSFER_OUT').length, 1);
    assert.equal(pair.filter(entry => entry.accountId === destinationId &&
      entry.transactionType === 'CREDIT' && entry.referenceType === 'TRANSFER_IN').length, 1);
    assert.ok(pair.every(entry => entry.amount === cmd.amount && entry.idempotencyKey === null));
  }

  for (const { cmd, type, referenceType } of cashCommands) {
    const stored = entries.filter(entry =>
      entry.accountId === cmd.accountId && entry.idempotencyKey === cmd.idempotencyKey);
    assert.equal(stored.length, 1);
    const entry = stored[0];
    assert.equal(entry.transferId, null);
    assert.equal(entry.transactionType, type);
    assert.equal(entry.referenceType, referenceType);
    assert.equal(entry.amount, cmd.amount);
    const replies = cashResults.filter(reply => reply.cmd === cmd);
    assert.equal(replies.length, 2);
    assert.equal(replies.filter(reply => !reply.result.isReplay).length, 1);
    for (const reply of replies) {
      assert.equal(reply.result.transaction.id, entry.id);
      assert.equal(reply.result.transaction.balanceAfter, entry.balanceAfter);
      assert.equal(Object.hasOwn(reply.result.transaction, 'idempotencyKey'), false);
    }
  }

  for (const account of finalBalances) {
    const reconciled = entries.filter(entry => entry.accountId === account.id).reduce((sum, entry) =>
      sum + (entry.transactionType === 'CREDIT' ? BigInt(entry.amount) : -BigInt(entry.amount)), 100n);
    assert.equal(account.balance, reconciled.toString());
  }
});

test('cash withdrawal and transfer: competing debits cannot overdraw and a rejected key remains reusable after funding', { timeout: 30000 }, async () => {
  const deposit = new DepositMoneyUseCase(uow);
  const withdraw = new WithdrawMoneyUseCase(uow);
  const cashCmd = cashCommand({ amount: '60' });
  const transferCmd = command({ amount: '60' });
  const settled = await Promise.allSettled([
    withdraw.executeWithResult(cashCmd),
    transfer.execute(transferCmd),
  ]);
  assert.equal(settled.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = settled.filter(result => result.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.errorCode, 'INSUFFICIENT_FUNDS');
  const cashWon = settled[0].status === 'fulfilled';
  assert.equal(await balanceOf(0), '40');
  assert.equal(await balanceOf(1), cashWon ? '100' : '160');
  assert.equal(await balanceOf(2), '100');
  assert.equal(await transferCount(), cashWon ? 0 : 1);
  assert.equal(await entryCount(), cashWon ? 1 : 2);
  assert.equal(await cashKeyCount(ids[0], cashCmd.idempotencyKey), cashWon ? 1 : 0);
  assert.equal(await prisma.transfer.count({ where: {
    sourceAccountId: ids[0], idempotencyKey: transferCmd.idempotencyKey,
  } }), cashWon ? 0 : 1);
  const beforeReplay = await balances();
  const winnerReplay = cashWon
    ? await withdraw.executeWithResult(cashCmd)
    : await transfer.execute(transferCmd);
  assert.equal(winnerReplay.isReplay, true);
  assert.deepEqual(await balances(), beforeReplay);

  const topUpCmd = cashCommand({ amount: '60' });
  const topUp = await deposit.executeWithResult(topUpCmd);
  assert.equal(topUp.isReplay, false);
  assert.equal(topUp.transaction.balanceAfter, '100');
  const recovered = cashWon
    ? await transfer.execute(transferCmd)
    : await withdraw.executeWithResult(cashCmd);
  assert.equal(recovered.isReplay, false, 'The insufficient-funds attempt must not reserve its key');
  assert.equal((await withdraw.executeWithResult(cashCmd)).isReplay, true);
  assert.equal((await transfer.execute(transferCmd)).isReplay, true);
  assert.equal((await deposit.executeWithResult(topUpCmd)).isReplay, true);
  assert.equal(await balanceOf(0), '40');
  assert.equal(await balanceOf(1), '160');
  assert.equal(await balanceOf(2), '100');
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 4);
  assert.equal(await cashKeyCount(ids[0], cashCmd.idempotencyKey), 1);
  assert.equal(await cashKeyCount(ids[0], topUpCmd.idempotencyKey), 1);
  const entries = (await db.query(
    `SELECT account_id AS "accountId", transaction_type AS "transactionType",
            reference_type AS "referenceType", amount::text, balance_after::text AS "balanceAfter"
     FROM financial_transactions WHERE account_id = ANY($1::text[]) ORDER BY reference_type::text`, [ids],
  )).rows;
  assert.deepEqual(entries, [
    { accountId: ids[0], transactionType: 'CREDIT', referenceType: 'CASH_DEPOSIT', amount: '60', balanceAfter: '100' },
    { accountId: ids[0], transactionType: 'DEBIT', referenceType: 'CASH_WITHDRAWAL', amount: '60', balanceAfter: '40' },
    { accountId: ids[1], transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '60', balanceAfter: '160' },
    { accountId: ids[0], transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '60', balanceAfter: '40' },
  ]);
});

// ---------------------------------------------------------------------------
// Step 06.1: ordered batch locking and transaction timing on real PostgreSQL
// ---------------------------------------------------------------------------

test('telemetry: one ordered batch lock deduplicates IDs, omits missing rows and skips an empty batch', async () => {
  const telemetry = new MoneyMovementTelemetry();
  const measured = new PrismaUnitOfWork(prisma, telemetry);
  const before = await balances();
  const locked = await measured.execute(async ctx => {
    assert.deepEqual(await ctx.accounts.lockManyForUpdate([]), []);
    return ctx.accounts.lockManyForUpdate([ids[1], ids[0], ids[1], randomUUID()]);
  });
  assert.deepEqual(locked.map(account => account.id), [ids[0], ids[1]].sort());
  assert.ok(locked.every(account => account.userId === userId && account.currentBalance === '100'));
  const snapshot = telemetry.snapshot();
  assert.deepEqual(snapshot.counters, { attempts: 1, committed: 1 });
  assert.equal(snapshot.timings.account_lock_query.count, 1);
  assert.ok(Number.isFinite(snapshot.timings.account_lock_query.sumMs));
  assert.ok(snapshot.timings.account_lock_query.sumMs >= 0);
  assert.deepEqual(await balances(), before);
  assert.equal(await entryCount(), 0);
  assert.equal(await transferCount(), 0);
});

test('telemetry: each transfer or replay uses one locking query and a committed replay adds no ledger entries', async () => {
  const telemetry = new MoneyMovementTelemetry();
  const measured = new TransferMoneyUseCase(new PrismaUnitOfWork(prisma, telemetry));
  const cmd = command();
  const first = await measured.execute(cmd);
  assert.equal(first.isReplay, false);
  const snapshot = telemetry.snapshot();
  assert.deepEqual(snapshot.counters, { attempts: 1, committed: 1 });
  for (const name of [
    'transaction_start', 'transaction_callback', 'transaction_finish', 'transaction_attempt', 'account_lock_query',
  ]) {
    assert.equal(snapshot.timings[name].count, 1);
    assert.ok(Number.isFinite(snapshot.timings[name].sumMs));
    assert.ok(snapshot.timings[name].sumMs >= 0);
  }
  assert.equal(await balanceOf(0), '90');
  assert.equal(await balanceOf(1), '110');
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);

  const beforeReplay = await balances();
  const replay = await measured.execute(cmd);
  assert.equal(replay.isReplay, true);
  assert.equal(replay.transfer.id, first.transfer.id);
  const after = telemetry.snapshot();
  assert.deepEqual(after.counters, { attempts: 2, committed: 2 });
  assert.equal(after.timings.account_lock_query.count, 2);
  assert.equal(after.timings.transaction_attempt.count, 2);
  assert.equal(snapshot.counters.committed, 1, 'The earlier snapshot must stay detached');
  assert.deepEqual(await balances(), beforeReplay);
  assert.equal(await transferCount(), 1);
  assert.equal(await entryCount(), 2);
});

// Step 06.4: real blocking, rejected work and retry statistics with evidence.
test('telemetry: a PostgreSQL-blocked transfer records the observed lock wait in one locking query', { timeout: 30000 }, async context => {
  const holder = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const telemetry = new MoneyMovementTelemetry();
  const measured = new TransferMoneyUseCase(unitOfWorkWithLimits({ timeout: 10000, maxWait: 5000 }, telemetry));
  let open = false, connected = false, outcome;
  try {
    await holder.connect(); connected = true;
    await holder.query('BEGIN'); open = true;
    await holder.query('SELECT id FROM bank_accounts WHERE id=$1 FOR UPDATE', [ids[0]]);
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    // Attach a rejection handler immediately while the observer polls the DB.
    outcome = measured.execute(command()).then(value => ({ value }), error => ({ error }));
    const deadline = performance.now() + 3000;
    let blocked = false;
    while (performance.now() < deadline) {
      blocked = (await db.query(
        'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid],
      )).rows[0].blocked;
      if (blocked) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(blocked, true, 'PostgreSQL must confirm a waiter blocked by the holder connection');
    assert.deepEqual(telemetry.snapshot().counters, { attempts: 1 });
    assert.equal(await balanceOf(0), '100');
    assert.equal(await balanceOf(1), '100');
    assert.equal(await entryCount(), 0);
    const holdStart = performance.now();
    await new Promise(resolve => setTimeout(resolve, 80));
    const heldAfterDetectionMs = performance.now() - holdStart;
    await holder.query('COMMIT'); open = false;
    const result = await outcome;
    if (result.error) throw result.error;
    assert.equal(result.value.isReplay, false);
    const snapshot = await recordTelemetry('lock-wait', telemetry, context, {
      blockingConfirmed: blocked, heldAfterDetectionMs,
    });
    assert.deepEqual(snapshot.counters, { attempts: 1, committed: 1 });
    assert.equal(snapshot.timings.account_lock_query.count, 1);
    assert.ok(snapshot.timings.account_lock_query.maxMs >= heldAfterDetectionMs,
      'The locking-query duration must include the confirmed held interval');
    assert.equal(await balanceOf(0), '90');
    assert.equal(await balanceOf(1), '110');
    assert.equal(await transferCount(), 1);
    assert.equal(await entryCount(), 2);
    const serialized = JSON.stringify(snapshot);
    assert.ok(ids.every(id => !serialized.includes(id)));
    assert.ok(!serialized.includes(userId));
  } finally {
    try { if (connected && open) await holder.query('ROLLBACK'); }
    finally {
      await holder.end();
      if (outcome) await outcome;
    }
  }
});

test('telemetry: insufficient funds records a rejected callback without committing or retrying', async context => {
  const telemetry = new MoneyMovementTelemetry();
  const cash = new WithdrawMoneyUseCase(new PrismaUnitOfWork(prisma, telemetry));
  const cmd = cashCommand({ amount: '101' });
  const before = await balances();
  await assert.rejects(cash.execute(cmd), error => error.errorCode === 'INSUFFICIENT_FUNDS');
  const snapshot = await recordTelemetry('business-rejected', telemetry, context);
  assert.deepEqual(snapshot.counters, { attempts: 1, rejected: 1 });
  for (const name of ['transaction_start', 'transaction_callback', 'transaction_finish', 'transaction_attempt', 'account_lock_query']) {
    assert.equal(snapshot.timings[name].count, 1);
    assert.ok(Number.isFinite(snapshot.timings[name].sumMs));
    assert.ok(snapshot.timings[name].sumMs >= 0);
  }
  assert.deepEqual(await balances(), before);
  assert.equal(await entryCount(), 0);
  assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), 0);
});

for (const exhaust of [false, true]) {
  test(`telemetry: real post-insert timeout ${exhaust ? 'exhaustion' : 'retry success'} matches committed database state`, { timeout: 30000 }, async context => {
    const telemetry = new MoneyMovementTelemetry();
    const timed = unitOfWorkWithLimits({ timeout: CASH_TIMEOUT_MS, maxWait: 5000 }, telemetry);
    const insertedIds = [];
    let attempts = 0;
    const delayed = withContext(ctx => {
      const attempt = ++attempts;
      return {
        ...ctx,
        transactions: {
          ...ctx.transactions,
          create: async input => {
            const record = await ctx.transactions.create(input);
            insertedIds.push(record.id);
            if (exhaust || attempt === 1) {
              await new Promise(resolve => setTimeout(resolve, CASH_TIMEOUT_MS + 150));
              await ctx.transactions.findByAccountAndIdempotencyKey(input.accountId, input.idempotencyKey);
            }
            return record;
          },
        },
      };
    }, timed);
    const cmd = cashCommand();
    const operation = new DepositMoneyUseCase(delayed).executeWithResult(cmd);
    if (exhaust) {
      await assert.rejects(operation, error => error.errorCode === 'TRANSACTION_BUSY' && error.httpStatus === 503);
    } else {
      const result = await operation;
      assert.equal(result.isReplay, false);
      assert.equal(result.transaction.id, insertedIds[1]);
    }
    assert.equal(attempts, 2);
    assert.equal(insertedIds.length, 2, 'Both attempts must actually insert before telemetry is assessed');
    const snapshot = await recordTelemetry(exhaust ? 'retry-exhausted' : 'retry-success', telemetry, context, {
      transactionTimeoutMs: CASH_TIMEOUT_MS, injectedDelayMs: CASH_TIMEOUT_MS + 150,
      delayedAttempts: exhaust ? 2 : 1,
    });
    assert.deepEqual(snapshot.counters, exhaust
      ? { attempts: 2, rejected: 2, retries: 1, retry_exhausted: 1 }
      : { attempts: 2, rejected: 1, retries: 1, committed: 1 });
    for (const name of ['transaction_start', 'transaction_callback', 'transaction_finish', 'transaction_attempt', 'account_lock_query']) {
      assert.equal(snapshot.timings[name].count, 2);
      assert.ok(Number.isFinite(snapshot.timings[name].sumMs));
      assert.ok(snapshot.timings[name].sumMs >= 0);
    }
    assert.equal(await balanceOf(0), exhaust ? '100' : '110');
    assert.equal(await balanceOf(1), '100');
    assert.equal(await balanceOf(2), '100');
    assert.equal(await entryCount(), exhaust ? 0 : 1);
    assert.equal(await cashKeyCount(cmd.accountId, cmd.idempotencyKey), exhaust ? 0 : 1);
    const abortedIds = exhaust ? insertedIds : [insertedIds[0]];
    assert.equal(await prisma.financialTransaction.count({ where: { id: { in: abortedIds } } }), 0);
  });
}

// ---------------------------------------------------------------------------
// Step 07.3: compact and batch transfer writes give the same results
// ---------------------------------------------------------------------------

const WRITE_MODES = ['off', 'on'];

/** A unit of work in one TRANSFER_COMPACT_WRITE mode, configured as the app does. */
const unitOfWorkInMode = (mode, telemetry) => new PrismaUnitOfWork(prisma, telemetry, {
  get: (key) => (key === 'TRANSFER_COMPACT_WRITE' ? mode : undefined),
});

/** The stored transfer row, read with pg so no Prisma mapping is involved. */
const storedTransfer = async (transferId) => (await db.query(
  `SELECT source_account_id, destination_account_id, initiated_by_user_id, amount::text, description,
          idempotency_key, status::text
   FROM transfers WHERE id = $1`, [transferId],
)).rows[0];

/** The ledger rows of one transfer without generated IDs and timestamps, DEBIT first. */
const storedLedger = async (transferId) => (await db.query(
  `SELECT account_id, transaction_type::text AS type, reference_type::text AS reference, amount::text,
          balance_after::text, description, status::text, idempotency_key
   FROM financial_transactions WHERE transfer_id = $1 ORDER BY transaction_type::text DESC`, [transferId],
)).rows;

for (const mode of WRITE_MODES) {
  test(`transfer write ${mode}: an amount above 2^53 with a leading zero stays exact in balances, entries and replays`, async () => {
    const amount = '9007199254740993'; // 2^53 + 1
    assert.notEqual(String(Number(amount)), amount, 'a JavaScript number would round this amount');
    await db.query('UPDATE bank_accounts SET current_balance = $2::numeric WHERE id = $1', [ids[0], amount]);
    const useCase = new TransferMoneyUseCase(unitOfWorkInMode(mode));
    const cmd = command({ amount: `0${amount}`, description: 'above 2^53' });

    // The same request sent 10 times at once: one creation, nine replays.
    const results = await Promise.all(Array.from({ length: 10 }, () => useCase.execute(cmd)));
    assert.equal(results.filter((result) => !result.isReplay).length, 1);
    const created = results.find((result) => !result.isReplay).transfer;
    for (const result of results) assert.deepEqual(result.transfer, created);
    assert.ok(created.createdAt instanceof Date);
    assert.deepEqual({ ...created, id: undefined, createdAt: undefined }, {
      id: undefined, createdAt: undefined,
      sourceAccountId: ids[0], destinationAccountId: ids[1], initiatedByUserId: userId,
      amount, description: 'above 2^53', idempotencyKey: cmd.idempotencyKey, status: 'COMPLETED',
    });

    assert.deepEqual(await storedTransfer(created.id), {
      source_account_id: ids[0], destination_account_id: ids[1], initiated_by_user_id: userId,
      amount, description: 'above 2^53', idempotency_key: cmd.idempotencyKey, status: 'COMPLETED',
    });
    const destinationAfter = (BigInt(amount) + 100n).toString();
    assert.deepEqual(await storedLedger(created.id), [
      { account_id: ids[0], type: 'DEBIT', reference: 'TRANSFER_OUT', amount, balance_after: '0',
        description: 'above 2^53', status: 'COMPLETED', idempotency_key: null },
      { account_id: ids[1], type: 'CREDIT', reference: 'TRANSFER_IN', amount, balance_after: destinationAfter,
        description: 'above 2^53', status: 'COMPLETED', idempotency_key: null },
    ]);
    assert.equal(await balanceOf(0), '0');
    assert.equal(await balanceOf(1), destinationAfter);
    assert.equal(await transferCount(), 1);
    assert.equal(await entryCount(), 2);
  });

  test(`transfer write ${mode}: 20 concurrent one-way transfers each see the previous balance`, async () => {
    const useCase = new TransferMoneyUseCase(unitOfWorkInMode(mode));
    await Promise.all(Array.from({ length: 20 }, () => useCase.execute(command({ amount: '1' }))));

    // Row locks serialize the transfers: a lost update would repeat a balance_after.
    const after = async (type) => (await db.query(
      `SELECT balance_after::text AS balance FROM financial_transactions
       WHERE account_id = ANY($1::text[]) AND transaction_type = $2::"TransactionType"
       ORDER BY balance_after`, [ids, type],
    )).rows.map((row) => row.balance);
    assert.deepEqual(await after('DEBIT'), Array.from({ length: 20 }, (_, i) => String(80 + i)));
    assert.deepEqual(await after('CREDIT'), Array.from({ length: 20 }, (_, i) => String(101 + i)));
    assert.equal(await balanceOf(0), '80');
    assert.equal(await balanceOf(1), '120');
  });

  test(`transfer write ${mode}: 40 concurrent crossed transfers finish, conserve money and pair every entry`, async () => {
    const useCase = new TransferMoneyUseCase(unitOfWorkInMode(mode));
    await Promise.all(Array.from({ length: 40 }, (_, i) => useCase.execute(command(i % 2
      ? { sourceAccountId: ids[1], destinationAccountNumber: numbers[0], amount: '1' }
      : { amount: '1' }))));

    assert.equal(await balanceOf(0), '100');
    assert.equal(await balanceOf(1), '100');
    assert.equal(await transferCount(), 40);
    assert.equal(await entryCount(), 80);
    // Every transfer has its DEBIT on the source and its CREDIT on the destination, same amount.
    const paired = await db.query(
      `SELECT count(*)::int AS n FROM transfers t
       WHERE t.initiated_by_user_id = $1
         AND EXISTS (SELECT 1 FROM financial_transactions e WHERE e.transfer_id = t.id
                     AND e.transaction_type = 'DEBIT' AND e.account_id = t.source_account_id AND e.amount = t.amount)
         AND EXISTS (SELECT 1 FROM financial_transactions e WHERE e.transfer_id = t.id
                     AND e.transaction_type = 'CREDIT' AND e.account_id = t.destination_account_id AND e.amount = t.amount)`,
      [userId],
    );
    assert.equal(paired.rows[0].n, 40);
  });
}

test('transfer write off vs on: the same requests give the same results, balances, transfers and ledger', async () => {
  // Fixed keys so both runs send identical requests; the fixture is reset between runs.
  const keys = Array.from({ length: 5 }, (_, i) => `step07-equivalence-${i}-${randomUUID()}`);
  const requests = [
    { amount: '10', description: 'first' },
    { sourceAccountId: ids[1], destinationAccountNumber: numbers[2], amount: '25' },
    { sourceAccountId: ids[2], destinationAccountNumber: numbers[0], amount: '7', description: null },
    { destinationAccountNumber: numbers[2], amount: '097', description: 'whole balance, leading zero' },
    { sourceAccountId: ids[1], destinationAccountNumber: numbers[0], amount: '85' },
  ].map((request, i) => command({ ...request, idempotencyKey: keys[i] }));
  const withoutGenerated = ({ id, createdAt, ...rest }) => rest;

  const run = async (mode) => {
    await resetFixture();
    const telemetry = new MoneyMovementTelemetry();
    const useCase = new TransferMoneyUseCase(unitOfWorkInMode(mode, telemetry));
    const results = [];
    for (const request of requests) results.push(await useCase.execute(request));
    const rejected = await useCase.execute(command({ amount: '86', idempotencyKey: `step07-insufficient-${keys[0]}` }))
      .then(() => 'accepted', (error) => error.errorCode);
    const replay = await useCase.execute(requests[0]);
    return {
      writes: telemetry.snapshot().timings.transfer_write?.count,
      outcome: {
        results: results.map((result) => ({ isReplay: result.isReplay, transfer: withoutGenerated(result.transfer) })),
        rejected,
        replay: { isReplay: replay.isReplay, sameId: replay.transfer.id === results[0].transfer.id,
          transfer: withoutGenerated(replay.transfer) },
        balances: await balances(),
        transfers: await Promise.all(results.map((result) => storedTransfer(result.transfer.id))),
        ledger: await Promise.all(results.map((result) => storedLedger(result.transfer.id))),
      },
    };
  };

  const batch = await run('off');
  const compact = await run('on');
  assert.deepEqual(compact.outcome, batch.outcome);
  // Both paths really ran: three write statements per new transfer in batch, one in compact.
  assert.equal(batch.writes, 15);
  assert.equal(compact.writes, 5);

  assert.equal(batch.outcome.rejected, 'INSUFFICIENT_FUNDS');
  assert.deepEqual(batch.outcome.replay.isReplay, true);
  assert.equal(batch.outcome.replay.sameId, true);
  assert.equal(batch.outcome.results[3].transfer.amount, '97');
  const final = Object.fromEntries(batch.outcome.balances.map((row) => [row.id, row.balance]));
  assert.deepEqual([final[ids[0]], final[ids[1]], final[ids[2]]], ['85', '0', '215']);
});

// ---------------------------------------------------------------------------
// Step 07.4: a failing compact write rolls back everything it touched
// ---------------------------------------------------------------------------

/** Balances, transfers and ledger entries of the fixture, to compare before and after. */
const fixtureState = async () => ({ balances: await balances(), transfers: await transferCount(), entries: await entryCount() });

/** Locks accounts 0 and 1 like the use case, then posts directly, bypassing its checks. */
const postDirectly = (overrides) => unitOfWorkInMode('on').execute(async (ctx) => {
  await ctx.accounts.lockManyForUpdate([ids[0], ids[1]]);
  return ctx.transfers.post({
    sourceAccountId: ids[0], destinationAccountId: ids[1], initiatedByUserId: userId,
    amount: '10', description: null, idempotencyKey: randomUUID(),
    sourceBalance: '90', destinationBalance: '110',
    ...overrides,
  });
});

/** Matches a PostgreSQL error by constraint name or message, wherever Prisma puts it. */
const databaseError = (text) => (error) => {
  const detail = `${error?.message ?? ''} ${JSON.stringify(error?.meta ?? {})} ${error?.cause?.message ?? ''}`;
  assert.ok(detail.includes(text), `expected "${text}" in: ${detail}`);
  return true;
};

for (const [name, overrides, expected] of [
  // Fails in the transfer insert, after both balances were already updated.
  ['an unknown initiating user (foreign key)', { initiatedByUserId: randomUUID() }, 'transfers_initiated_by_user_id_fkey'],
  ['a zero amount (transfer check)', { amount: '0' }, 'transfers_amount_positive_check'],
  // Fails in the balance update itself.
  ['a negative source balance (account check)', { sourceBalance: '-1' }, 'bank_accounts_balance_nonnegative_check'],
  ['a balance over 18 digits (NUMERIC(18,0))', { destinationBalance: '1000000000000000000' }, 'numeric field overflow'],
]) {
  test(`transfer write on: ${name} rolls back balances, transfer and entries`, async () => {
    const before = await fixtureState();
    await assert.rejects(postDirectly(overrides), databaseError(expected));
    assert.deepEqual(await fixtureState(), before);
  });
}

test('transfer write on: a reused idempotency key (unique) rolls back without touching the first transfer', async () => {
  const first = await new TransferMoneyUseCase(unitOfWorkInMode('on')).execute(command());
  const before = await fixtureState();
  const firstLedger = await storedLedger(first.transfer.id);

  await assert.rejects(
    postDirectly({ idempotencyKey: first.transfer.idempotencyKey, sourceBalance: '80', destinationBalance: '120' }),
    databaseError('transfers_source_account_id_idempotency_key_key'),
  );
  assert.deepEqual(await fixtureState(), before);
  assert.deepEqual(await storedLedger(first.transfer.id), firstLedger);
  assert.equal(await balanceOf(0), '90');
});

test('transfer write on: a missing destination row writes nothing and rolls back the source balance', async () => {
  const before = await fixtureState();
  await assert.rejects(postDirectly({ destinationAccountId: randomUUID() }), /Transfer was not posted/);
  assert.deepEqual(await fixtureState(), before);
});

test('transfer write on: an error after the compact write rolls back everything it wrote', async () => {
  const before = await fixtureState();
  const failing = withContext((ctx) => ({
    ...ctx,
    transfers: {
      ...ctx.transfers,
      post: async (input) => {
        await ctx.transfers.post(input);
        throw new Error('injected after compact write');
      },
    },
  }), unitOfWorkInMode('on'));
  await assert.rejects(new TransferMoneyUseCase(failing).execute(command()), /injected after compact write/);
  assert.deepEqual(await fixtureState(), before);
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
