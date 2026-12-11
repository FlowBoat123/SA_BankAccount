// Compiled telemetry and Unit of Work; transaction stubs, no database required.
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
const { MoneyMovementTelemetry } = require('../../dist/common/observability/money-movement-telemetry');
const { PrismaUnitOfWork } = require('../../dist/modules/money-movement/infrastructure/persistence/prisma-unit-of-work');

test('telemetry retains fixed-size aggregates after 100000 observations and rejects dynamic labels', () => {
  const telemetry = new MoneyMovementTelemetry();
  for (let i = 0; i < 100000; i++) {
    telemetry.increment('attempts');
    telemetry.observe('account_lock_query', i % 20000);
    telemetry.observe(`account-${i}`, 1);
    telemetry.increment(`key-${i}`);
  }
  const snapshot = telemetry.snapshot();
  assert.deepEqual(snapshot.counters, { attempts: 100000 });
  assert.deepEqual(Object.keys(snapshot.timings), ['account_lock_query']);
  const metric = snapshot.timings.account_lock_query;
  assert.deepEqual(Object.keys(metric).sort(), ['buckets', 'count', 'maxMs', 'sumMs']);
  assert.equal(metric.count, 100000);
  assert.equal(metric.sumMs, 999950000);
  assert.equal(metric.maxMs, 19999);
  assert.equal(metric.buckets.length, 13);
  assert.deepEqual(metric.buckets, snapshot.bucketUpperBoundsMs.map(upper => 5 * (upper + 1)));
  assert.ok(!JSON.stringify(snapshot).includes('account-'));
  const edited = telemetry.snapshot();
  edited.timings.account_lock_query.buckets.fill(-1);
  assert.deepEqual(telemetry.snapshot(), snapshot);
  telemetry.reset();
  assert.deepEqual(telemetry.snapshot().counters, {});
  assert.deepEqual(telemetry.snapshot().timings, {});
  telemetry.observe('account_lock_query', 3);
  assert.equal(telemetry.snapshot().timings.account_lock_query.count, 1);
  assert.equal(snapshot.timings.account_lock_query.count, 100000);
});

test('telemetry counts both callbacks when an aborted callback is retried once', async () => {
  const telemetry = new MoneyMovementTelemetry();
  let callbacks = 0;
  const prisma = { $transaction: work => work({}) };
  const result = await new PrismaUnitOfWork(prisma, telemetry).execute(async () => {
    if (++callbacks === 1) throw new Prisma.PrismaClientKnownRequestError('aborted', {
      code: 'P2034', clientVersion: 'test',
    });
    return 42;
  });
  assert.equal(result, 42);
  const snapshot = telemetry.snapshot();
  assert.deepEqual(snapshot.counters, { attempts: 2, rejected: 1, retries: 1, committed: 1 });
  for (const name of ['transaction_start', 'transaction_callback', 'transaction_finish', 'transaction_attempt']) {
    assert.equal(snapshot.timings[name].count, 2);
    assert.ok(Number.isFinite(snapshot.timings[name].sumMs));
    assert.ok(snapshot.timings[name].sumMs >= 0);
  }
});

test('telemetry does not classify an ambiguous failure after the callback as a commit or retry', async () => {
  const telemetry = new MoneyMovementTelemetry();
  const error = new Error('Connection lost while confirming commit');
  let calls = 0;
  const prisma = { $transaction: async work => { calls++; await work({}); throw error; } };
  await assert.rejects(new PrismaUnitOfWork(prisma, telemetry).execute(async () => 42), thrown => thrown === error);
  assert.equal(calls, 1);
  const snapshot = telemetry.snapshot();
  assert.deepEqual(snapshot.counters, { attempts: 1, rejected: 1 });
  assert.equal(snapshot.timings.transaction_callback.count, 1);
  assert.equal(snapshot.timings.transaction_finish.count, 1);
});
