// Retry policy of PrismaUnitOfWork against a stubbed $transaction. No database needed.
// Run after `npm run build`: node --test test/e2e/phase2-retry-policy.e2e.cjs
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { PrismaUnitOfWork } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-unit-of-work');

const prismaError = (code, message) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test', meta: { error: message } });
const deadlock = () => prismaError('P2034', 'Transaction failed due to a write conflict or a deadlock');
const expired = () => prismaError('P2028',
  'Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5150 ms passed since the start of the transaction.');

/** Fails the first `failures.length` calls with the given errors, then resolves. */
function stubPrisma(failures) {
  const stub = { calls: 0 };
  stub.$transaction = async (callback) => {
    const failure = failures[stub.calls++];
    if (failure) throw failure;
    return callback({});
  };
  return stub;
}

test('retries an aborted transaction (P2034) once and returns the second result', async () => {
  const prisma = stubPrisma([deadlock()]);
  assert.equal(await new PrismaUnitOfWork(prisma).execute(async () => 'ok'), 'ok');
  assert.equal(prisma.calls, 2);
});

test('retries an expired interactive transaction (P2028 expired) once', async () => {
  const prisma = stubPrisma([expired()]);
  assert.equal(await new PrismaUnitOfWork(prisma).execute(async () => 'ok'), 'ok');
  assert.equal(prisma.calls, 2);
});

test('returns 503 TRANSACTION_BUSY after exactly two aborted attempts', async () => {
  const prisma = stubPrisma([deadlock(), expired(), deadlock()]);
  await assert.rejects(new PrismaUnitOfWork(prisma).execute(async () => 'unreachable'),
    (error) => error.errorCode === 'TRANSACTION_BUSY' && error.httpStatus === 503);
  assert.equal(prisma.calls, 2);
});

test('never retries errors that do not prove a rollback', async () => {
  const notRetried = [
    prismaError('P2002', 'Unique constraint failed'),
    prismaError('P2028', 'Transaction API error: Unable to start a transaction in the given time.'),
    prismaError('P2028', 'Transaction API error: Transaction already committed'),
    new Error('Connection terminated unexpectedly'),
    { errorCode: 'INSUFFICIENT_FUNDS', httpStatus: 409 },
  ];
  for (const error of notRetried) {
    const prisma = stubPrisma([error]);
    await assert.rejects(new PrismaUnitOfWork(prisma).execute(async () => 'unreachable'), (thrown) => thrown === error);
    assert.equal(prisma.calls, 1, `retried: ${error.message ?? error.errorCode}`);
  }
});

test('a business error thrown inside the callback is not retried', async () => {
  let runs = 0;
  const prisma = { $transaction: async (callback) => callback({}) };
  const businessError = Object.assign(new Error('Insufficient funds'), { errorCode: 'INSUFFICIENT_FUNDS' });
  await assert.rejects(new PrismaUnitOfWork(prisma).execute(async () => { runs++; throw businessError; }),
    (thrown) => thrown === businessError);
  assert.equal(runs, 1);
});
