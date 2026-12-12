// Run after npm run build. TransferAdmission with a fake config first, then the
// environment rules, then HTTP through the real app and PostgreSQL (migrated).
require('reflect-metadata');
require('dotenv').config({ quiet: true });
const test = require('node:test');
const assert = require('node:assert/strict');
const { request: httpRequest } = require('node:http');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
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

test('environment: admission defaults to off, 8 running, 128 queued, 3000 ms, and rejects values out of range', () => {
  const { validateEnv } = require('../../dist/common/config/env.schema');
  const required = { DATABASE_URL: 'postgresql://user@localhost/env_test', JWT_ACCESS_SECRET: 'env-test' };
  const read = env => [env.TRANSFER_ADMISSION, env.TRANSFER_ACTIVE_LIMIT, env.TRANSFER_QUEUE_LIMIT, env.TRANSFER_QUEUE_WAIT_MS];
  assert.deepEqual(read(validateEnv(required)), ['off', 8, 128, 3000]);
  assert.deepEqual(read(validateEnv({
    ...required, TRANSFER_ADMISSION: 'account', TRANSFER_ACTIVE_LIMIT: '4',
    TRANSFER_QUEUE_LIMIT: '0', TRANSFER_QUEUE_WAIT_MS: '250',
  })), ['account', 4, 0, 250]);
  for (const [name, value] of [
    ['TRANSFER_ADMISSION', 'queue'],
    ['TRANSFER_ACTIVE_LIMIT', '0'], ['TRANSFER_ACTIVE_LIMIT', '101'], ['TRANSFER_ACTIVE_LIMIT', '2.5'],
    ['TRANSFER_QUEUE_LIMIT', '-1'], ['TRANSFER_QUEUE_LIMIT', '1025'],
    ['TRANSFER_QUEUE_WAIT_MS', '0'], ['TRANSFER_QUEUE_WAIT_MS', '15001'],
  ]) {
    assert.throws(() => validateEnv({ ...required, [name]: value }), new RegExp(`${name}:`), `${name}=${value}`);
  }
});

test('HTTP: a full queue answers 503 TRANSFER_OVERLOADED without writing, and a client that disconnects leaves the queue', { timeout: 60000 }, async () => {
  const url = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
    throw new Error('Set E2E_DATABASE_URL to a dedicated PostgreSQL database ending in _test');
  }
  const secret = `admission-test-${randomUUID()}`;
  Object.assign(process.env, {
    DATABASE_URL: url, NODE_ENV: 'test', JWT_ACCESS_SECRET: secret, JWT_ACCESS_TTL: '15m',
    TRANSFER_ADMISSION: 'global', TRANSFER_ACTIVE_LIMIT: '1', TRANSFER_QUEUE_LIMIT: '1', TRANSFER_QUEUE_WAIT_MS: '10000',
  });
  // AppModule reads and validates the environment when it is first loaded.
  const { createApplication } = require('../../dist/bootstrap');

  const db = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const locker = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const userId = randomUUID(), sourceId = randomUUID(), destinationId = randomUUID();
  const destinationNumber = `Q${destinationId.slice(0, 16)}`;
  let app, connected = false, lockerConnected = false, holdingLock = false;
  try {
    await db.connect(); connected = true;
    await db.query("INSERT INTO users(user_id,email,full_name,password_hash,updated_at) VALUES($1,$2,'Admission test','unused',now())",
      [userId, `admission-${userId}@example.test`]);
    for (const [id, number, balance] of [[sourceId, `P${sourceId.slice(0, 16)}`, 1000], [destinationId, destinationNumber, 0]]) {
      await db.query("INSERT INTO bank_accounts(id,user_id,account_number,account_name,account_type,current_balance,updated_at) VALUES($1,$2,$3,'Admission test','PAYMENT',$4,now())",
        [id, userId, number, balance]);
    }
    app = await createApplication();
    await app.listen(0, '127.0.0.1');
    const endpoint = `${await app.getUrl()}/api/v1/transfers`;
    const telemetry = app.get(MoneyMovementTelemetry);
    const admission = app.get(TransferAdmission);
    // Record every call the controller makes, with the signal it passes.
    const signals = [];
    const run = admission.run.bind(admission);
    admission.run = (source, recipient, work, signal) => {
      signals.push(signal);
      return run(source, recipient, work, signal);
    };
    const until = async (condition, what) => {
      const deadline = Date.now() + 10000;
      while (!condition()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    const token = jwt.sign({ sub: userId }, secret, { expiresIn: '15m' });
    const body = JSON.stringify({ sourceAccountId: sourceId, destinationAccountNumber: destinationNumber, amount: '10' });
    const headers = key => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': key });
    const transfer = async key => {
      const response = await fetch(endpoint, { method: 'POST', headers: headers(key), body, signal: AbortSignal.timeout(15000) });
      return { status: response.status, envelope: await response.json() };
    };
    const [firstKey, droppedKey, rejectedKey] = ['first', 'dropped', 'rejected'].map(name => `admission-${name}-${randomUUID()}`);

    // Hold the source row so the first transfer keeps the only slot.
    await locker.connect(); lockerConnected = true;
    await locker.query('BEGIN'); holdingLock = true;
    await locker.query('SELECT id FROM bank_accounts WHERE id = $1 FOR UPDATE', [sourceId]);
    telemetry.reset();
    const first = transfer(firstKey);
    await until(() => signals.length === 1, 'the first transfer to start');

    // The second request takes the only queue place; its client will disconnect.
    const dropped = httpRequest(endpoint, {
      method: 'POST', headers: { ...headers(droppedKey), 'Content-Length': Buffer.byteLength(body) },
    });
    // destroy() may emit 'socket hang up'; only 'close' matters here.
    dropped.on('error', () => {});
    const droppedClosed = new Promise(resolve => dropped.once('close', resolve));
    dropped.end(body);
    await until(() => signals.length === 2, 'the second transfer to be queued');

    const overloaded = await transfer(rejectedKey);
    assert.equal(overloaded.status, 503, JSON.stringify(overloaded.envelope));
    assert.equal(overloaded.envelope.success, false);
    assert.equal(overloaded.envelope.error.code, 'TRANSFER_OVERLOADED');

    dropped.destroy();
    await droppedClosed;
    await until(() => signals[1].aborted, 'the disconnect to abort the queued request');
    await until(() => telemetry.snapshot().counters.queue_cancelled === 1, 'the queued request to leave');

    await locker.query('ROLLBACK'); holdingLock = false;
    const created = await first;
    assert.equal(created.status, 201, JSON.stringify(created.envelope));
    // The 503 wrote nothing, so the same key now creates the transfer.
    const retried = await transfer(rejectedKey);
    assert.equal(retried.status, 201, JSON.stringify(retried.envelope));

    const stored = await db.query('SELECT idempotency_key AS key FROM transfers WHERE initiated_by_user_id = $1', [userId]);
    assert.deepEqual(stored.rows.map(row => row.key).sort(), [firstKey, rejectedKey].sort());
    const balances = await db.query('SELECT id, current_balance::text AS balance FROM bank_accounts WHERE id = ANY($1::text[])', [[sourceId, destinationId]]);
    assert.deepEqual(Object.fromEntries(balances.rows.map(row => [row.id, row.balance])), { [sourceId]: '980', [destinationId]: '20' });
    const entries = await db.query('SELECT count(*)::int AS n FROM financial_transactions WHERE account_id = ANY($1::text[])', [[sourceId, destinationId]]);
    assert.equal(entries.rows[0].n, 4);
    const { counters } = telemetry.snapshot();
    assert.deepEqual(
      [counters.queue_admitted, counters.queue_full, counters.queue_cancelled, counters.queue_timeout],
      [2, 1, 1, undefined],
    );
  } finally {
    if (holdingLock) await locker.query('ROLLBACK');
    if (lockerConnected) await locker.end();
    if (app) await app.close();
    if (connected) {
      try {
        await db.query('BEGIN');
        await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1::text[])', [[sourceId, destinationId]]);
        await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [userId]);
        await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [userId]);
        await db.query('DELETE FROM users WHERE user_id = $1', [userId]);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      finally { await db.end(); }
    } else await db.end();
  }
});
