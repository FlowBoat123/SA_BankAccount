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
