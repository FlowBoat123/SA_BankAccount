const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Client } = require('pg');

const databaseUrl = new URL(process.env.DATABASE_URL || 'postgresql://localhost/missing');
const apiUrl = new URL(process.env.SMOKE_BASE_URL || 'http://127.0.0.1:3000/api/v1');
const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];

if (!['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
    !loopbackHosts.includes(databaseUrl.hostname) ||
    !databaseUrl.pathname.endsWith('_test')) {
  throw new Error('Set DATABASE_URL to a local PostgreSQL database ending in _test');
}
if (apiUrl.protocol !== 'http:' || !loopbackHosts.includes(apiUrl.hostname)) {
  throw new Error('Set SMOKE_BASE_URL to the local Docker API');
}

const db = new Client({ connectionString: databaseUrl.href });
const base = apiUrl.href.replace(/\/$/, '');

async function request(route, { token, key, body, status = 200 } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (key) headers['Idempotency-Key'] = key;
  if (body) headers['Content-Type'] = 'application/json';

  const response = await fetch(base + route, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, status, route + ' returned an unexpected HTTP status');
  return response.json();
}

async function main() {
  await db.connect();
  let userId;
  try {
    await request('/accounts', { status: 401 });
    const email = 'docker-' + randomUUID() + '@example.test';
    const password = 'DockerSmoke123!';
    const registration = await request('/auth/register', {
      body: { email, password, confirmPassword: password, fullName: 'Docker Smoke' },
      status: 201,
    });
    userId = registration.data.id;
    const login = await request('/auth/login', { body: { email, password } });
    const token = login.data.accessToken;
    const openAccount = initialDeposit => request('/accounts', {
      token,
      body: { accountName: 'Docker Smoke', accountType: 'PAYMENT', initialDeposit },
      status: 201,
    });
    const source = (await openAccount('100000')).data;
    const target = (await openAccount('0')).data;
    const transfer = {
      sourceAccountId: source.id,
      destinationAccountNumber: target.accountNumber,
      amount: '10000',
    };
    const key = randomUUID();
    const posted = await request('/transfers', { token, key, body: transfer, status: 201 });
    const replay = await request('/transfers', { token, key, body: transfer });
    assert.deepEqual(replay.data, posted.data);
    const conflict = await request('/transfers', {
      token, key, body: { ...transfer, amount: '10001' }, status: 409,
    });
    assert.equal(conflict.error.code, 'IDEMPOTENCY_KEY_REUSED');
    const ledger = await db.query(
      'SELECT count(*)::int AS count FROM financial_transactions WHERE transfer_id = $1',
      [posted.data.id],
    );
    assert.equal(ledger.rows[0].count, 2);

    const historyPath = '/accounts/' + source.id + '/transactions';
    for (const type of ['CREDIT', 'DEBIT']) {
      const cash = { type, amount: '10' };
      const cashKey = randomUUID();
      const original = await request(historyPath, { token, key: cashKey, body: cash, status: 201 });
      const duplicate = await request(historyPath, { token, key: cashKey, body: cash });
      assert.deepEqual(duplicate.data, original.data);
      assert.equal(original.data.idempotencyKey, undefined);
      const reusedKey = await request(historyPath, {
        token, key: cashKey, body: { ...cash, amount: '11' }, status: 409,
      });
      assert.equal(reusedKey.error.code, 'IDEMPOTENCY_KEY_REUSED');
    }

    const sourceBalance = await request('/accounts/' + source.id, { token });
    const targetBalance = await request('/accounts/' + target.id, { token });
    assert.equal(sourceBalance.data.currentBalance, '90000');
    assert.equal(targetBalance.data.currentBalance, '10000');
    const history = await request(historyPath, { token });
    assert.equal(history.pagination.total, 4);
    assert.ok(history.data.every(row => row.idempotencyKey === undefined));
    console.log('Docker smoke passed: auth, transfer, cash replay, ledger, balances and history.');
  } finally {
    try {
      if (userId) {
        await db.query(
          'DELETE FROM financial_transactions WHERE account_id IN (SELECT id FROM bank_accounts WHERE user_id = $1)',
          [userId],
        );
        await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [userId]);
        await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [userId]);
        await db.query('DELETE FROM users WHERE user_id = $1', [userId]);
      }
    } finally {
      await db.end();
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

