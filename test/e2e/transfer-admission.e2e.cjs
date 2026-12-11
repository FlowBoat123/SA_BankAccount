// TransferAdmission from dist with a fake config; no database. Run after npm run build.
require('reflect-metadata');
const test = require('node:test');
const assert = require('node:assert/strict');
const { TransferAdmission } = require('../../dist/modules/money-movement/infrastructure/transfer-admission');
const { MoneyMovementTelemetry } = require('../../dist/common/observability/money-movement-telemetry');
const { TransferOverloadedError } = require('../../dist/modules/money-movement/domain/errors');

function setup(overrides) {
  const settings = {
    TRANSFER_ADMISSION: 'global',
    TRANSFER_ACTIVE_LIMIT: 1,
    TRANSFER_QUEUE_LIMIT: 1,
    TRANSFER_QUEUE_WAIT_MS: 10000,
    ...overrides,
  };
  const config = {
    getOrThrow(key) {
      if (!(key in settings)) throw new Error(`missing setting ${key}`);
      return settings[key];
    },
  };
  const telemetry = new MoneyMovementTelemetry();
  return { gate: new TransferAdmission(config, telemetry), telemetry };
}

// Let every resolved promise chain (release, admit, start the next work) run.
const settle = () => new Promise(resolve => setImmediate(resolve));

const overloaded = error => {
  assert.ok(error instanceof TransferOverloadedError);
  assert.equal(error.httpStatus, 503);
  assert.equal(error.errorCode, 'TRANSFER_OVERLOADED');
  return true;
};

// Starts transfers whose work stays running until the test finishes it.
function heldTransfers(gate, count, keyOf) {
  const started = [];
  const holds = [];
  let running = 0, maxRunning = 0;
  const results = Array.from({ length: count }, (_, i) => {
    const hold = Promise.withResolvers();
    holds.push(hold);
    const [source, recipient] = keyOf(i);
    return gate.run(source, recipient, async () => {
      started.push(i);
      maxRunning = Math.max(maxRunning, ++running);
      try { return await hold.promise; } finally { running--; }
    });
  });
  return { started, holds, results, maxRunning: () => maxRunning };
}

test('off mode starts every transfer at once and records no admission metrics', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ADMISSION: 'off', TRANSFER_QUEUE_LIMIT: 0 });
  const held = heldTransfers(gate, 5, () => ['A', 'X']);
  assert.deepEqual(held.started, [0, 1, 2, 3, 4]);
  held.holds.forEach((hold, i) => hold.resolve(i));
  assert.deepEqual(await Promise.all(held.results), [0, 1, 2, 3, 4]);
  assert.deepEqual(telemetry.snapshot().counters, {});
  assert.deepEqual(telemetry.snapshot().timings, {});
});

test('global mode runs at most the active limit and starts queued transfers in arrival order', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 2, TRANSFER_QUEUE_LIMIT: 10 });
  // Every transfer uses different accounts: global mode does not look at them.
  const held = heldTransfers(gate, 5, i => [`source-${i}`, `recipient-${i}`]);
  await settle();
  assert.deepEqual(held.started, [0, 1]);
  held.holds[1].resolve(1);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2]);
  held.holds[0].resolve(0);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 3]);
  held.holds[3].resolve(3);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 3, 4]);
  held.holds[2].resolve(2);
  held.holds[4].resolve(4);
  assert.deepEqual(await Promise.all(held.results), [0, 1, 2, 3, 4]);
  assert.equal(held.maxRunning(), 2);
  const { counters, timings } = telemetry.snapshot();
  assert.deepEqual(counters, { queue_admitted: 5 });
  assert.equal(timings.transfer_queue_wait.count, 5);
});

test('global mode rejects with 503 TRANSFER_OVERLOADED when the queue is full and never runs that work', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1 });
  const hold = Promise.withResolvers();
  const first = gate.run('A', 'X', () => hold.promise);
  const queued = gate.run('B', 'Y', async () => 'queued');
  await assert.rejects(gate.run('C', 'Z', async () => assert.fail('rejected work must not run')), overloaded);
  hold.resolve('first');
  assert.equal(await first, 'first');
  assert.equal(await queued, 'queued');
  // Once the queue has room, the same request is accepted.
  assert.equal(await gate.run('C', 'Z', async () => 'retried'), 'retried');
  const { counters, timings } = telemetry.snapshot();
  assert.deepEqual(counters, { queue_admitted: 3, queue_full: 1 });
  assert.equal(timings.transfer_queue_wait.count, 4);
});

test('a queue limit of 0 rejects as soon as every slot is taken', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 2, TRANSFER_QUEUE_LIMIT: 0 });
  const held = heldTransfers(gate, 2, i => [`source-${i}`, `recipient-${i}`]);
  await assert.rejects(gate.run('C', 'Z', async () => assert.fail('rejected work must not run')), overloaded);
  held.holds.forEach((hold, i) => hold.resolve(i));
  await Promise.all(held.results);
  assert.equal(await gate.run('C', 'Z', async () => 'accepted'), 'accepted');
  assert.deepEqual(telemetry.snapshot().counters, { queue_admitted: 3, queue_full: 1 });
});

test('a transfer that fails still frees its slot for the next queued transfer', async () => {
  const { gate } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1 });
  const hold = Promise.withResolvers();
  const failing = gate.run('A', 'X', () => hold.promise);
  const next = gate.run('B', 'Y', async () => 'next');
  hold.reject(new Error('insufficient funds'));
  await assert.rejects(failing, /insufficient funds/);
  assert.equal(await next, 'next');
  assert.equal(await gate.run('C', 'Z', async () => 'free'), 'free');
});

test('account mode keeps the order of transfers on a shared source or recipient and runs independent ones at once', async () => {
  const { gate } = setup({ TRANSFER_ADMISSION: 'account', TRANSFER_ACTIVE_LIMIT: 4, TRANSFER_QUEUE_LIMIT: 10 });
  const pairs = [
    ['A', 'X'], // 0 starts
    ['A', 'Y'], // 1 same source as 0: waits
    ['B', 'X'], // 2 same recipient as 0: waits
    ['C', 'Z'], // 3 independent: starts although 1 and 2 are queued
    ['B', 'Y'], // 4 shares B with 2 and Y with 1: must not pass them
  ];
  const held = heldTransfers(gate, pairs.length, i => pairs[i]);
  await settle();
  assert.deepEqual(held.started, [0, 3]);
  held.holds[0].resolve(0);
  await settle();
  assert.deepEqual(held.started, [0, 3, 1, 2]);
  held.holds[1].resolve(1);
  await settle();
  assert.deepEqual(held.started, [0, 3, 1, 2], 'B is still held by transfer 2');
  held.holds[2].resolve(2);
  await settle();
  assert.deepEqual(held.started, [0, 3, 1, 2, 4]);
  held.holds[3].resolve(3);
  held.holds[4].resolve(4);
  assert.deepEqual(await Promise.all(held.results), [0, 1, 2, 3, 4]);
  assert.equal(held.maxRunning(), 3);
});

test('account mode lets a queued transfer pass an earlier one only when they share no account', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ADMISSION: 'account', TRANSFER_ACTIVE_LIMIT: 3, TRANSFER_QUEUE_LIMIT: 10 });
  const pairs = [
    ['A', 'X'], // 0 starts
    ['B', 'W'], // 1 starts
    ['E', 'V'], // 2 starts; all three slots are taken
    ['A', 'Y'], // 3 waits for A
    ['D', 'Y'], // 4 shares recipient Y with 3, so it stays behind 3
    ['C', 'Z'], // 5 waits only for a slot
  ];
  const held = heldTransfers(gate, pairs.length, i => pairs[i]);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2]);
  // A slot frees up while A is still held: 5 starts before 3 and 4.
  held.holds[1].resolve(1);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 5]);
  // Another free slot is not enough for 4: Y is queued earlier by 3.
  held.holds[2].resolve(2);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 5]);
  held.holds[0].resolve(0);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 5, 3]);
  held.holds[3].resolve(3);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2, 5, 3, 4]);
  held.holds[4].resolve(4);
  held.holds[5].resolve(5);
  assert.deepEqual(await Promise.all(held.results), [0, 1, 2, 3, 4, 5]);
  assert.equal(held.maxRunning(), 3);
  assert.deepEqual(telemetry.snapshot().counters, { queue_admitted: 6 });
});

test('account mode still applies the active limit and the queue limit to independent transfers', async () => {
  const { gate } = setup({ TRANSFER_ADMISSION: 'account', TRANSFER_ACTIVE_LIMIT: 2, TRANSFER_QUEUE_LIMIT: 1 });
  const held = heldTransfers(gate, 3, i => [`source-${i}`, `recipient-${i}`]);
  await settle();
  assert.deepEqual(held.started, [0, 1]);
  await assert.rejects(gate.run('D', 'V', async () => assert.fail('rejected work must not run')), overloaded);
  held.holds[0].resolve(0);
  await settle();
  assert.deepEqual(held.started, [0, 1, 2]);
  held.holds[1].resolve(1);
  held.holds[2].resolve(2);
  assert.deepEqual(await Promise.all(held.results), [0, 1, 2]);
  assert.equal(held.maxRunning(), 2);
});

test('a transfer queued longer than TRANSFER_QUEUE_WAIT_MS fails with 503, never runs and frees its place', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1, TRANSFER_QUEUE_WAIT_MS: 50 });
  const hold = Promise.withResolvers();
  const first = gate.run('A', 'X', () => hold.promise);
  const queuedAt = performance.now();
  const expired = assert.rejects(gate.run('B', 'Y', async () => assert.fail('expired work must not run')), overloaded);
  // While it waits, the queue is full.
  await assert.rejects(gate.run('C', 'Z', async () => assert.fail('rejected work must not run')), overloaded);
  await expired;
  assert.ok(performance.now() - queuedAt >= 45, 'rejected before the wait limit');
  // Its place is free again although the first transfer is still running.
  const next = gate.run('D', 'W', async () => 'next');
  hold.resolve('first');
  assert.equal(await first, 'first');
  assert.equal(await next, 'next');
  const { counters, timings } = telemetry.snapshot();
  assert.deepEqual(counters, { queue_admitted: 2, queue_full: 1, queue_timeout: 1 });
  assert.equal(timings.transfer_queue_wait.count, 4);
  assert.ok(timings.transfer_queue_wait.maxMs >= 45);
});

test('a client that disconnects while queued leaves at once, its work never runs and its place is reused', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1 });
  const hold = Promise.withResolvers();
  const first = gate.run('A', 'X', () => hold.promise);
  const client = new AbortController();
  const cancelled = gate.run('A', 'X', async () => assert.fail('cancelled work must not run'), client.signal);
  client.abort(new Error('client disconnected'));
  await assert.rejects(cancelled, /client disconnected/);
  const next = gate.run('B', 'Y', async () => 'next');
  hold.resolve('first');
  assert.equal(await first, 'first');
  assert.equal(await next, 'next');
  assert.deepEqual(telemetry.snapshot().counters, { queue_admitted: 2, queue_cancelled: 1 });
});

test('account mode: a waiter that leaves no longer keeps later transfers on its accounts waiting', async () => {
  const { gate } = setup({ TRANSFER_ADMISSION: 'account', TRANSFER_ACTIVE_LIMIT: 2, TRANSFER_QUEUE_LIMIT: 10 });
  const hold = Promise.withResolvers();
  const first = gate.run('A', 'X', () => hold.promise);
  const client = new AbortController();
  // Waits for A; C->Y then waits behind it because both send to Y.
  const cancelled = gate.run('A', 'Y', async () => assert.fail('cancelled work must not run'), client.signal);
  let started = false;
  const behind = gate.run('C', 'Y', async () => { started = true; return 'behind'; });
  await settle();
  assert.equal(started, false);
  client.abort(new Error('client disconnected'));
  await assert.rejects(cancelled, /client disconnected/);
  assert.equal(await behind, 'behind', 'started without waiting for A to be released');
  hold.resolve('first');
  assert.equal(await first, 'first');
});

test('an already aborted signal is rejected before admission and the work never runs', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1 });
  const client = new AbortController();
  client.abort(new Error('client disconnected'));
  await assert.rejects(gate.run('A', 'X', async () => assert.fail('must not run'), client.signal), /client disconnected/);
  assert.equal(await gate.run('A', 'X', async () => 'free'), 'free');
  assert.deepEqual(telemetry.snapshot().counters, { queue_admitted: 1 });
});

test('a disconnect after the transfer started does not interrupt it', async () => {
  const { gate, telemetry } = setup({ TRANSFER_ACTIVE_LIMIT: 1, TRANSFER_QUEUE_LIMIT: 1 });
  const hold = Promise.withResolvers();
  const client = new AbortController();
  const running = gate.run('A', 'X', () => hold.promise, client.signal);
  await settle();
  client.abort(new Error('client disconnected'));
  hold.resolve('committed');
  assert.equal(await running, 'committed');
  assert.equal(await gate.run('A', 'X', async () => 'free'), 'free');
  assert.deepEqual(telemetry.snapshot().counters, { queue_admitted: 2 });
});
