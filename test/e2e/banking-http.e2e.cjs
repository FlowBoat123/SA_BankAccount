// Real main.js, Nest controllers/pipes/guards, PostgreSQL, and TCP HTTP. No mocks.
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { createServer: createHttpServer, request: httpRequest } = require('node:http');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
require('dotenv').config({ quiet: true });

const root = resolve(__dirname, '../..');
const runId = `http-e2e-${randomUUID()}`;
const secret = `e2e-only-${randomUUID()}`;
const password = 'E2ePassword123!';
let db, server, base, alice, bob;
let dbConnected = false;
let startupLogs = '';

async function httpResponse(path, { method = 'GET', body, token, headers = {}, status = 200, code } = {}) {
  const response = await fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const expectedStatuses = Array.isArray(status) ? status : [status];
  assert.ok(expectedStatuses.includes(response.status),
    `${method} ${path}: expected ${expectedStatuses.join(' or ')}, got ${response.status}: ${text}`);
  assert.match(response.headers.get('x-request-id') || '', /^[0-9a-f-]{36}$/i);
  if (response.status === 204) {
    assert.equal(text, '');
    return { status: response.status, envelope: undefined };
  }
  assert.match(response.headers.get('content-type'), /application\/json/);
  const envelope = JSON.parse(text);
  assert.equal(envelope.success, response.status < 400);
  assert.equal(envelope.meta.requestId, response.headers.get('x-request-id'));
  if (response.status >= 400) {
    assert.equal(typeof envelope.error.message, 'string');
    assert.equal(typeof envelope.error.code, 'string');
    assert.equal(envelope.data, undefined);
    assert.equal(envelope.error.stack, undefined);
    if (code) assert.equal(envelope.error.code, code);
  } else {
    assert.ok(Object.hasOwn(envelope, 'data'));
    assert.equal(envelope.error, undefined);
  }
  return { status: response.status, envelope };
}

async function http(path, options) {
  return (await httpResponse(path, options)).envelope;
}

async function httpBatch(requests) {
  // Observe every caller's outcome before asserting so one rejection does not
  // short-circuit the remaining HTTP requests.
  const results = await Promise.allSettled(requests);
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(rejected.length, 0,
    rejected.map(result => result.reason?.stack || String(result.reason)).join('\n'));
  return results.map(result => result.value);
}

async function accountLedgerState(accountId) {
  const accounts = await db.query(
    'SELECT current_balance::text AS balance FROM bank_accounts WHERE id = $1', [accountId],
  );
  assert.equal(accounts.rows.length, 1);
  const entries = await db.query(
    `SELECT id, transaction_type AS "transactionType", reference_type AS "referenceType",
            amount::text, balance_after::text AS "balanceAfter", description,
            idempotency_key AS "idempotencyKey"
     FROM financial_transactions WHERE account_id = $1 ORDER BY id`, [accountId],
  );
  return { balance: accounts.rows[0].balance, entries: entries.rows };
}

async function cashRequestWithDroppedResponse(path, { body, token, idempotencyKey }) {
  let upstreamResponse, proxyError, requestCount = 0;
  let finishHandler;
  const handled = new Promise(resolve => { finishHandler = resolve; });
  const proxy = createHttpServer(async (request, response) => {
    requestCount++;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const upstream = await fetch(`${base}${path}`, {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: {
          'Content-Type': request.headers['content-type'],
          Authorization: request.headers.authorization,
          'Idempotency-Key': request.headers['idempotency-key'],
        },
        body: Buffer.concat(chunks),
      });
      // A successful API response follows the transaction commit. Read its
      // complete response, but never forward headers or a body to the caller.
      upstreamResponse = { status: upstream.status, envelope: await upstream.json() };
    } catch (error) {
      proxyError = error;
    } finally {
      response.destroy();
      finishHandler();
    }
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });

  try {
    const payload = JSON.stringify(body);
    // Use one native HTTP request: there is no automatic client retry, and a
    // timeout or a received HTTP response must fail rather than simulate loss.
    await assert.rejects(new Promise((_resolve, reject) => {
      const client = httpRequest({
        hostname: '127.0.0.1', port: proxy.address().port, path: '/drop', method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`, 'Idempotency-Key': idempotencyKey, Connection: 'close',
        },
      }, response => {
        response.resume();
        reject(new Error('Expected a dropped socket, but the caller received an HTTP response'));
      });
      client.once('error', reject);
      client.setTimeout(15000, () => {
        client.destroy(Object.assign(new Error('Lost-response client timed out'), { code: 'ETIMEDOUT' }));
      });
      client.end(payload);
    }), { code: 'ECONNRESET' });
    await handled;
    if (proxyError) throw proxyError;
    assert.equal(requestCount, 1);
    return upstreamResponse;
  } finally {
    const closed = new Promise((resolve, reject) => {
      proxy.close(error => error ? reject(error) : resolve());
    });
    proxy.closeAllConnections();
    await closed;
    if (requestCount > 0) await handled;
  }
}

async function register(name) {
  const email = `${runId}-${name}@example.test`;
  const body = { email, fullName: `E2E ${name}`, password, confirmPassword: password };
  const registered = await http('/auth/register', { method: 'POST', body, status: 201 });
  assert.equal(registered.data.email, email);
  assert.equal(registered.data.passwordHash, undefined);
  assert.equal(registered.data.password, undefined);
  const login = await http('/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(login.data.user.id, registered.data.id);
  assert.equal(login.data.user.passwordHash, undefined);
  return { ...registered.data, token: login.data.accessToken, registration: body };
}

async function open(user, balance = '0') {
  return (await http('/accounts', {
    method: 'POST', token: user.token, status: 201,
    body: { accountName: 'HTTP E2E', accountType: 'PAYMENT', initialDeposit: balance },
  })).data;
}

before(async () => {
  const connectionString = process.env.E2E_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString || !decodeURIComponent(new URL(connectionString).pathname.slice(1)).endsWith('_test')) {
    throw new Error('Set E2E_DATABASE_URL to a dedicated PostgreSQL database ending in _test');
  }
  // Guard above runs BEFORE migrations or any database writes.
  // Check connectivity first so setup failures show the real PostgreSQL error.
  db = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  await db.connect();
  dbConnected = true;
  try { execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    cwd: root, env: { ...process.env, DATABASE_URL: connectionString }, timeout: 60000, stdio: 'pipe',
  }); } catch (error) {
    throw new Error(`E2E migration failed: ${error.stderr?.toString() || error.message}`);
  }
  const socket = createServer();
  await new Promise((ok, fail) => { socket.once('error', fail); socket.listen(0, '127.0.0.1', ok); });
  const port = socket.address().port;
  await new Promise(ok => socket.close(ok));
  base = `http://127.0.0.1:${port}/api/v1`;
  server = spawn(process.execPath, ['dist/main.js'], {
    cwd: root, env: { ...process.env, DATABASE_URL: connectionString, NODE_ENV: 'test', PORT: String(port),
      JWT_ACCESS_SECRET: secret, JWT_ACCESS_TTL: '15m', BCRYPT_ROUNDS: '4' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let spawnError;
  server.on('error', error => { spawnError = error; });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on('data', chunk => { startupLogs = (startupLogs + chunk).slice(-8000); });
  }
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (server.exitCode !== null) throw new Error(`App exited during startup:\n${startupLogs}`);
    try {
      const r = await fetch(`${base}/accounts`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 401) { ready = true; break; }
    } catch { /* wait for the real listener */ }
    await new Promise(ok => setTimeout(ok, 150));
  }
  assert.ok(ready, `App did not become ready:\n${startupLogs}`);
  alice = await register('alice');
  bob = await register('bob');
}, { timeout: 100000 });

after(async () => {
  try {
    if (server && server.exitCode === null) {
      const exited = once(server, 'exit');
      server.kill('SIGTERM');
      const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    }
  } finally {
    if (dbConnected) {
      try {
        // Restrict cleanup to this run, including registrations from a failed assertion.
        await db.query('BEGIN');
        const ids = (await db.query('SELECT user_id FROM users WHERE email LIKE $1', [`${runId}-%`])).rows.map(r => r.user_id);
        const accounts = (await db.query('SELECT id FROM bank_accounts WHERE user_id = ANY($1::text[])', [ids])).rows.map(r => r.id);
        await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1::text[])', [accounts]);
        await db.query('DELETE FROM transfers WHERE initiated_by_user_id = ANY($1::text[])', [ids]);
        await db.query('DELETE FROM bank_accounts WHERE user_id = ANY($1::text[])', [ids]);
        await db.query('DELETE FROM users WHERE user_id = ANY($1::text[])', [ids]);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      finally { await db.end(); }
    } else if (db) await db.end();
  }
});

test('full lifecycle over HTTP: money, history, close, and replay after close', async () => {
  const a = await open(alice, '100000');
  const b = await open(bob);
  assert.equal(a.currency, 'VND');
  const tx = (type, amount) => http(`/accounts/${a.id}/transactions`, {
    method: 'POST', token: alice.token, body: { type, amount }, status: 201,
  });
  assert.equal((await tx('CREDIT', '400000')).data.balanceAfter, '500000');
  assert.equal((await tx('DEBIT', '100000')).data.balanceAfter, '400000');
  const transfer = { sourceAccountId: a.id, destinationAccountNumber: b.accountNumber, amount: '250000' };
  const headers = { 'Idempotency-Key': randomUUID() };
  const original = await http('/transfers', { method: 'POST', token: alice.token, body: transfer, headers, status: 201 });
  const replay = await http('/transfers', { method: 'POST', token: alice.token, body: transfer, headers });
  assert.deepEqual(replay.data, original.data);
  assert.equal((await http(`/accounts/${a.id}`, { token: alice.token })).data.currentBalance, '150000');
  assert.equal((await http(`/accounts/${b.id}`, { token: bob.token })).data.currentBalance, '250000');
  const history = await http(`/accounts/${a.id}/transactions?page=1&limit=10`, { token: alice.token });
  assert.deepEqual(history.pagination, { page: 1, limit: 10, total: 4, totalPages: 1 });
  assert.deepEqual(history.data.map(t => t.referenceType).sort(), ['OPENING_DEPOSIT', 'CASH_DEPOSIT', 'CASH_WITHDRAWAL', 'TRANSFER_OUT'].sort());
  const debits = await http(`/accounts/${a.id}/transactions?type=DEBIT`, { token: alice.token });
  assert.equal(debits.data.length, 2);
  assert.ok(debits.data.every(t => t.transactionType === 'DEBIT'));
  const incoming = await http(`/accounts/${b.id}/transactions`, { token: bob.token });
  assert.equal(incoming.data.length, 1);
  assert.equal(incoming.data[0].transferId, original.data.id);
  await http(`/accounts/${a.id}`, { method: 'DELETE', token: alice.token, status: 409, code: 'ACCOUNT_HAS_BALANCE' });
  await tx('DEBIT', '150000');
  await http(`/accounts/${a.id}`, { method: 'DELETE', token: alice.token, status: 204 });
  const closed = (await http(`/accounts/${a.id}`, { token: alice.token })).data;
  assert.equal(closed.status, 'CLOSED');
  assert.ok(closed.closedAt);
  assert.deepEqual((await http('/transfers', { method: 'POST', token: alice.token, body: transfer, headers })).data, original.data);
  assert.equal((await http(`/accounts/${a.id}/transactions`, { token: alice.token })).pagination.total, 5);
  const list = await http('/accounts?page=1&limit=1', { token: alice.token });
  assert.equal(list.pagination.limit, 1);
  assert.ok(list.data.every(account => account.id !== b.id));
});

test('guard rejects missing, invalid and expired bearer tokens', async () => {
  for (const token of [undefined, 'invalid-token', jwt.sign({ sub: alice.id }, secret, { expiresIn: -1 })]) {
    await http('/accounts', { token, status: 401, code: 'UNAUTHORIZED' });
    await http('/accounts', { method: 'POST', token, body: {}, status: 401 });
  }
});

test('identity rejects duplicate email, wrong password and malformed DTOs', async () => {
  await http('/auth/register', { method: 'POST', body: alice.registration, status: 409, code: 'EMAIL_EXISTS' });
  await http('/auth/login', { method: 'POST', body: { email: alice.email, password: 'wrong' }, status: 401, code: 'INVALID_CREDENTIALS' });
  const invalid = await http('/auth/register', { method: 'POST', body: { ...alice.registration, email: 'invalid', extra: true }, status: 400, code: 'VALIDATION_ERROR' });
  assert.ok(invalid.error.details.some(d => d.field === 'email'));
  assert.ok(invalid.error.details.some(d => d.field === 'extra'));
});

test('DTO validation rejects invalid UUIDs, pagination, body types and extra fields', async () => {
  await http('/accounts/not-a-uuid', { token: alice.token, status: 400, code: 'VALIDATION_ERROR' });
  await http('/accounts?page=0', { token: alice.token, status: 400, code: 'VALIDATION_ERROR' });
  await http('/accounts', { method: 'POST', token: alice.token, status: 400, code: 'VALIDATION_ERROR',
    body: { accountName: 'Invalid', accountType: 'UNKNOWN', initialDeposit: 123, userId: bob.id } });
  const a = await open(alice);
  await http(`/accounts/${a.id}/transactions?from=invalid`, { token: alice.token, status: 400, code: 'VALIDATION_ERROR' });
  for (const amount of ['-1', '0', '1.5', 100]) {
    await http(`/accounts/${a.id}/transactions`, { method: 'POST', token: alice.token,
      body: { type: 'CREDIT', amount }, status: 400 });
  }
  assert.equal((await http(`/accounts/${a.id}`, { token: alice.token })).data.currentBalance, '0');
});

test('ownership protects reads, history, writes, close and transfers with 404', async () => {
  const a = await open(alice, '1000');
  const b = await open(bob);
  for (const [path, method, body] of [
    [`/accounts/${a.id}`, 'GET'], [`/accounts/${a.id}/transactions`, 'GET'],
    [`/accounts/${a.id}`, 'DELETE'], [`/accounts/${a.id}/transactions`, 'POST', { type: 'DEBIT', amount: '1' }],
    ['/transfers', 'POST', { sourceAccountId: a.id, destinationAccountNumber: b.accountNumber, amount: '1' }],
  ]) await http(path, { method, body, token: bob.token, headers: { 'Idempotency-Key': randomUUID() }, status: 404, code: 'ACCOUNT_NOT_FOUND' });
  assert.equal((await http(`/accounts/${a.id}`, { token: alice.token })).data.currentBalance, '1000');
});

test('transfer header validation, insufficient funds and closed destination do not move money', async () => {
  const a = await open(alice, '100');
  const b = await open(bob);
  const body = { sourceAccountId: a.id, destinationAccountNumber: b.accountNumber, amount: '101' };
  for (const key of [undefined, 'short', 'x'.repeat(129)]) {
    await http('/transfers', { method: 'POST', token: alice.token, body, headers: key ? { 'Idempotency-Key': key } : {}, status: 400, code: 'HTTP_ERROR' });
  }
  await http('/transfers', { method: 'POST', token: alice.token, body, headers: { 'Idempotency-Key': randomUUID() }, status: 409, code: 'INSUFFICIENT_FUNDS' });
  await http(`/accounts/${b.id}`, { method: 'DELETE', token: bob.token, status: 204 });
  await http('/transfers', { method: 'POST', token: alice.token, body: { ...body, amount: '1' }, headers: { 'Idempotency-Key': randomUUID() }, status: 404, code: 'ACCOUNT_NOT_FOUND' });
  assert.equal((await http(`/accounts/${a.id}`, { token: alice.token })).data.currentBalance, '100');
  assert.equal((await http(`/accounts/${a.id}/transactions`, { token: alice.token })).pagination.total, 1);
});

test('transfer replay: same key and payload returns 200, changed payload returns 409 without another debit', async () => {
  const a = await open(alice, '100');
  const b = await open(bob);
  const body = { sourceAccountId: a.id, destinationAccountNumber: b.accountNumber, amount: '10' };
  const headers = { 'Idempotency-Key': randomUUID() };
  const created = await http('/transfers', { method: 'POST', token: alice.token, body, headers, status: 201 });
  for (const change of [{ amount: '11' }, { description: 'different' }]) {
    await http('/transfers', { method: 'POST', token: alice.token, body: { ...body, ...change }, headers, status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  }
  const replay = await http('/transfers', { method: 'POST', token: alice.token, body, headers, status: 200 });
  assert.equal(replay.data.id, created.data.id);
  assert.equal(replay.data.amount, '10');
  assert.equal((await http(`/accounts/${a.id}`, { token: alice.token })).data.currentBalance, '90');
  assert.equal((await http(`/accounts/${b.id}`, { token: bob.token })).data.currentBalance, '10');
});

// Step 05.1: real HTTP cash replay, conflicting requests and ownership.
for (const [type, referenceType, expectedBalance] of [
  ['CREDIT', 'CASH_DEPOSIT', '110'],
  ['DEBIT', 'CASH_WITHDRAWAL', '90'],
]) {
  test(`cash HTTP ${type}: 20 simultaneous requests with a fresh key post exactly once`, { timeout: 30000 }, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const key = randomUUID();
    const headers = { 'Idempotency-Key': key };
    const body = { type, amount: '10', description: 'parallel cash request' };
    const before = await accountLedgerState(account.id);

    // No warm-up request: every caller races to create the same movement.
    const responses = await httpBatch(Array.from({ length: 20 }, () => httpResponse(path, {
      method: 'POST', token: alice.token, body, headers, status: [200, 201],
    })));
    assert.equal(responses.filter(response => response.status === 201).length, 1);
    assert.equal(responses.filter(response => response.status === 200).length, 19);
    const created = responses.find(response => response.status === 201).envelope.data;
    for (const response of responses) {
      assert.deepEqual(response.envelope.data, created);
      assert.equal(Object.hasOwn(response.envelope.data, 'idempotencyKey'), false);
      assert.equal(Object.hasOwn(response.envelope.data, 'isReplay'), false);
    }
    assert.equal(created.accountId, account.id);
    assert.equal(created.transactionType, type);
    assert.equal(created.referenceType, referenceType);
    assert.equal(created.amount, '10');
    assert.equal(created.balanceAfter, expectedBalance);

    const state = await accountLedgerState(account.id);
    assert.equal(state.balance, expectedBalance);
    // The opening deposit is already in the ledger; only one new row is allowed.
    assert.equal(state.entries.length, before.entries.length + 1);
    assert.deepEqual(state.entries.filter(entry => entry.id !== created.id), before.entries);
    assert.deepEqual(state.entries.find(entry => entry.id === created.id), {
      id: created.id, transactionType: type, referenceType,
      amount: '10', balanceAfter: expectedBalance, description: body.description, idempotencyKey: key,
    });
    assert.equal((await http(`/accounts/${account.id}`, { token: alice.token })).data.currentBalance, expectedBalance);
    const history = await http(`${path}?page=1&limit=100`, { token: alice.token });
    assert.equal(history.pagination.total, state.entries.length);
    assert.equal(history.data.filter(entry => entry.id === created.id).length, 1);
    assert.ok(history.data.every(entry => !Object.hasOwn(entry, 'idempotencyKey')));
  });

  test(`cash HTTP ${type}: changed amount, description or type conflicts and preserves the original replay`, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const headers = { 'Idempotency-Key': randomUUID() };
    const body = { type, amount: '10', description: 'original cash request' };
    const created = await http(path, { method: 'POST', token: alice.token, body, headers, status: 201 });
    const state = await accountLedgerState(account.id);

    for (const change of [
      { amount: '11' },
      { description: 'changed description' },
      { type: type === 'CREDIT' ? 'DEBIT' : 'CREDIT' },
    ]) {
      await http(path, {
        method: 'POST', token: alice.token, body: { ...body, ...change }, headers,
        status: 409, code: 'IDEMPOTENCY_KEY_REUSED',
      });
      assert.deepEqual(await accountLedgerState(account.id), state);
    }
    const replay = await http(path, { method: 'POST', token: alice.token, body, headers, status: 200 });
    assert.deepEqual(replay.data, created.data);
    assert.deepEqual(await accountLedgerState(account.id), state);
    assert.equal(state.balance, expectedBalance);
  });

  test(`cash HTTP ${type}: concurrent different payloads with one key create one winner and one conflict`, { timeout: 30000 }, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const key = randomUUID();
    const headers = { 'Idempotency-Key': key };
    const before = await accountLedgerState(account.id);
    const bodies = ['10', '11'].map(amount => ({ type, amount, description: 'conflicting cash requests' }));
    const responses = await httpBatch(bodies.map(body => httpResponse(path, {
      method: 'POST', token: alice.token, body, headers,
      status: [201, 409], code: 'IDEMPOTENCY_KEY_REUSED',
    })));
    assert.equal(responses.filter(response => response.status === 201).length, 1);
    assert.equal(responses.filter(response => response.status === 409).length, 1);
    const winnerIndex = responses.findIndex(response => response.status === 201);
    const winner = responses[winnerIndex].envelope.data;
    const winningBody = bodies[winnerIndex];
    const balance = (type === 'CREDIT'
      ? 100n + BigInt(winningBody.amount)
      : 100n - BigInt(winningBody.amount)).toString();
    assert.equal(winner.amount, winningBody.amount);
    assert.equal(winner.balanceAfter, balance);

    const state = await accountLedgerState(account.id);
    assert.equal(state.balance, balance);
    assert.equal(state.entries.length, before.entries.length + 1);
    assert.deepEqual(state.entries.filter(entry => entry.id !== winner.id), before.entries);
    assert.deepEqual(state.entries.find(entry => entry.id === winner.id), {
      id: winner.id, transactionType: type, referenceType,
      amount: winningBody.amount, balanceAfter: balance,
      description: winningBody.description, idempotencyKey: key,
    });
    const replay = await http(path, {
      method: 'POST', token: alice.token, body: winningBody, headers, status: 200,
    });
    assert.deepEqual(replay.data, winner);
    assert.deepEqual(await accountLedgerState(account.id), state);
  });

  test(`cash HTTP ${type}: authentication and ownership protect both new requests and replay`, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const headers = { 'Idempotency-Key': randomUUID() };
    const body = { type, amount: '10', description: 'owned cash request' };
    const before = await accountLedgerState(account.id);
    const rejectedTokens = [undefined, 'invalid-token', jwt.sign({ sub: alice.id }, secret, { expiresIn: -1 })];

    for (const token of rejectedTokens) {
      await http(path, { method: 'POST', token, body, headers, status: 401, code: 'UNAUTHORIZED' });
    }
    await http(path, { method: 'POST', token: bob.token, body, headers, status: 404, code: 'ACCOUNT_NOT_FOUND' });
    assert.deepEqual(await accountLedgerState(account.id), before);

    const created = await http(path, { method: 'POST', token: alice.token, body, headers, status: 201 });
    const state = await accountLedgerState(account.id);
    for (const token of rejectedTokens) {
      await http(path, { method: 'POST', token, body, headers, status: 401, code: 'UNAUTHORIZED' });
    }
    // A stranger must not learn whether an existing key matches the payload.
    for (const strangerBody of [body, { ...body, amount: '11' }]) {
      await http(path, {
        method: 'POST', token: bob.token, body: strangerBody, headers, status: 404, code: 'ACCOUNT_NOT_FOUND',
      });
    }
    assert.deepEqual(await accountLedgerState(account.id), state);
    const replay = await http(path, { method: 'POST', token: alice.token, body, headers, status: 200 });
    assert.deepEqual(replay.data, created.data);
    assert.deepEqual(await accountLedgerState(account.id), state);
    assert.equal(state.balance, expectedBalance);
    assert.equal(state.entries.length, before.entries.length + 1);
  });
}

// Step 05.2: committed requests whose response is lost, and replay after close.
for (const [type, referenceType, expectedBalance] of [
  ['CREDIT', 'CASH_DEPOSIT', '110'],
  ['DEBIT', 'CASH_WITHDRAWAL', '90'],
]) {
  test(`cash HTTP ${type}: a socket lost after commit replays the original entry without posting again`, { timeout: 30000 }, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const key = randomUUID();
    const headers = { 'Idempotency-Key': key };
    const body = { type, amount: '10', description: 'response lost after cash commit' };
    const before = await accountLedgerState(account.id);

    const observed = await cashRequestWithDroppedResponse(path, {
      body, token: alice.token, idempotencyKey: key,
    });
    assert.equal(observed.status, 201);
    assert.equal(observed.envelope.success, true);
    const original = observed.envelope.data;
    assert.equal(original.accountId, account.id);
    assert.equal(original.transactionType, type);
    assert.equal(original.referenceType, referenceType);
    assert.equal(original.amount, body.amount);
    assert.equal(original.balanceAfter, expectedBalance);
    assert.equal(Object.hasOwn(original, 'idempotencyKey'), false);

    // Verify the first request really committed, independently of the response
    // captured by the proxy, before sending the caller's retry.
    const committed = await accountLedgerState(account.id);
    assert.equal(committed.balance, expectedBalance);
    assert.equal(committed.entries.length, before.entries.length + 1);
    assert.deepEqual(committed.entries.filter(entry => entry.id !== original.id), before.entries);
    assert.deepEqual(committed.entries.find(entry => entry.id === original.id), {
      id: original.id, transactionType: type, referenceType,
      amount: body.amount, balanceAfter: expectedBalance, description: body.description, idempotencyKey: key,
    });

    for (let retry = 0; retry < 2; retry++) {
      const replay = await http(path, { method: 'POST', token: alice.token, body, headers, status: 200 });
      assert.deepEqual(replay.data, original);
      assert.deepEqual(await accountLedgerState(account.id), committed);
    }
    assert.equal((await http(`/accounts/${account.id}`, { token: alice.token })).data.currentBalance, expectedBalance);
    const history = await http(`${path}?page=1&limit=100`, { token: alice.token });
    assert.equal(history.pagination.total, committed.entries.length);
    assert.equal(history.data.filter(entry => entry.id === original.id).length, 1);
    assert.ok(history.data.every(entry => !Object.hasOwn(entry, 'idempotencyKey')));
  });

  test(`cash HTTP ${type}: replay survives later writes and account closure while new movements remain blocked`, async () => {
    const account = await open(alice, '100');
    const path = `/accounts/${account.id}/transactions`;
    const key = randomUUID();
    const headers = { 'Idempotency-Key': key };
    const body = { type, amount: '10', description: 'original snapshot before close' };
    const before = await accountLedgerState(account.id);
    const original = (await http(path, {
      method: 'POST', token: alice.token, body, headers, status: 201,
    })).data;

    // Bring the current balance to zero through the API so closure follows the
    // real business rules, rather than changing account state directly in SQL.
    const settlement = (await http(path, {
      method: 'POST', token: alice.token, status: 201,
      headers: { 'Idempotency-Key': randomUUID() },
      body: { type: 'DEBIT', amount: expectedBalance, description: 'withdraw remaining balance to close' },
    })).data;
    assert.equal(settlement.balanceAfter, '0');
    await http(`/accounts/${account.id}`, { method: 'DELETE', token: alice.token, status: 204 });
    const closed = (await http(`/accounts/${account.id}`, { token: alice.token })).data;
    assert.equal(closed.status, 'CLOSED');
    assert.equal(closed.currentBalance, '0');
    assert.ok(closed.closedAt);

    const state = await accountLedgerState(account.id);
    assert.equal(state.balance, '0');
    assert.equal(state.entries.length, before.entries.length + 2);
    assert.deepEqual(state.entries.filter(entry => entry.id !== original.id && entry.id !== settlement.id), before.entries);
    assert.deepEqual(state.entries.find(entry => entry.id === original.id), {
      id: original.id, transactionType: type, referenceType,
      amount: body.amount, balanceAfter: expectedBalance, description: body.description, idempotencyKey: key,
    });

    const replay = await http(path, { method: 'POST', token: alice.token, body, headers, status: 200 });
    assert.deepEqual(replay.data, original);
    assert.equal(replay.data.balanceAfter, expectedBalance);
    assert.equal(Object.hasOwn(replay.data, 'idempotencyKey'), false);
    assert.deepEqual(await accountLedgerState(account.id), state);

    await http(path, {
      method: 'POST', token: alice.token, body: { ...body, amount: '11' }, headers,
      status: 409, code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await http(path, {
      method: 'POST', token: alice.token, body, headers: { 'Idempotency-Key': randomUUID() },
      status: 409, code: 'ACCOUNT_NOT_ACTIVE',
    });
    await http(path, { method: 'POST', token: alice.token, body, status: 409, code: 'ACCOUNT_NOT_ACTIVE' });
    await http(path, { method: 'POST', token: bob.token, body, headers, status: 404, code: 'ACCOUNT_NOT_FOUND' });
    assert.deepEqual(await accountLedgerState(account.id), state);
    const history = await http(`${path}?page=1&limit=100`, { token: alice.token });
    assert.equal(history.pagination.total, state.entries.length);
    assert.deepEqual(history.data.find(entry => entry.id === original.id), original);
    assert.ok(history.data.every(entry => !Object.hasOwn(entry, 'idempotencyKey')));
  });
}

test('phase2 HTTP: cursor feed first, next, last pages match legacy history', async () => {
  const a = await open(alice, '100');
  for (let i = 0; i < 4; i++) {
    await http(`/accounts/${a.id}/transactions`, {
      method: 'POST', token: alice.token, body: { type: 'CREDIT', amount: '1' }, status: 201,
    });
  }
  const endpoint = `/accounts/${a.id}/transactions/feed`;

  const first = (await http(`${endpoint}?limit=2`, { token: alice.token })).data;
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, first.items[1].id);

  const second = (await http(`${endpoint}?limit=2&cursor=${first.nextCursor}`, { token: alice.token })).data;
  assert.equal(second.items.length, 2);
  assert.equal(second.hasMore, true);
  assert.equal(second.nextCursor, second.items[1].id);

  const last = (await http(`${endpoint}?limit=2&cursor=${second.nextCursor}`, { token: alice.token })).data;
  assert.equal(last.items.length, 1);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextCursor, null);

  const feedItems = [...first.items, ...second.items, ...last.items];
  assert.equal(new Set(feedItems.map(t => t.id)).size, 5);

  const legacy = await http(`/accounts/${a.id}/transactions?limit=20`, { token: alice.token });
  assert.equal(legacy.pagination.total, 5);
  assert.deepEqual(feedItems.map(t => t.id), legacy.data.map(t => t.id));
  assert.deepEqual(feedItems, legacy.data);
});

test('phase2 HTTP: feed rejects missing token, foreign account, invalid params and unknown cursor', async () => {
  const a = await open(alice, '100');
  const endpoint = `/accounts/${a.id}/transactions/feed`;

  await http(endpoint, { status: 401, code: 'UNAUTHORIZED' });
  await http(endpoint, { token: bob.token, status: 404, code: 'ACCOUNT_NOT_FOUND' });

  for (const query of [
    'limit=0',
    'limit=101',
    'cursor=invalid',
    'page=2',
    'from=invalid',
    'from=2026-02-01T00:00:00.000Z&to=2026-01-01T00:00:00.000Z',
  ]) {
    await http(`${endpoint}?${query}`, { token: alice.token, status: 400, code: 'VALIDATION_ERROR' });
  }

  await http(`${endpoint}?cursor=${randomUUID()}`, { token: alice.token, status: 400, code: 'VALIDATION_ERROR' });
});
