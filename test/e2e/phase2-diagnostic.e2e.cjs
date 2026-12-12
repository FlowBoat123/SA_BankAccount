// Real API child process, IPC and PostgreSQL; requires build and migrations.
require('dotenv').config({ quiet: true });
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');

test('diagnostic IPC reads the API telemetry, resets it and closes the child process', { timeout: 60000 }, async () => {
  const url = process.env.DATABASE_URL;
  if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
    throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database ending in _test');
  }
  const db = new Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  const userId = randomUUID(), accountId = randomUUID();
  const secret = `diagnostic-test-${randomUUID()}`;
  let child, connected = false, sequence = 0, logs = '';
  const pending = new Map();
  const request = command => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`IPC timeout: ${command}\n${logs}`)); }, 10000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.send({ id, command }, error => {
      if (error) { pending.get(id)?.reject(error); pending.delete(id); }
    });
  });
  try {
    await db.connect(); connected = true;
    await db.query("INSERT INTO users(user_id,email,full_name,password_hash,updated_at) VALUES($1,$2,'Diagnostic test','unused',now())",
      [userId, `diagnostic-${userId}@example.test`]);
    await db.query("INSERT INTO bank_accounts(id,user_id,account_number,account_name,account_type,current_balance,updated_at) VALUES($1,$2,$3,'Diagnostic test','PAYMENT',0,now())",
      [accountId, userId, `D${accountId.slice(0, 16)}`]);
    // Ask the OS for an available port, then pass the actual positive port to
    // the child: application environment validation intentionally rejects 0.
    const socket = createServer();
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.listen(0, '127.0.0.1', resolve);
    });
    const port = socket.address().port;
    await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    child = fork(resolve(__dirname, '../../scripts/phase2/diagnostic-server.cjs'), [], {
      env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test', PORT: String(port), JWT_ACCESS_SECRET: secret, JWT_ACCESS_TTL: '15m', BCRYPT_ROUNDS: '4' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-8000); });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Diagnostic startup timeout\n${logs}`)), 25000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Diagnostic exited: ${code}\n${logs}`)); });
      child.on('message', message => {
        if (message.ready) { clearTimeout(timer); resolve(message); }
        else if (pending.has(message.id)) { pending.get(message.id).resolve(message); pending.delete(message.id); }
      });
    });
    child.on('exit', () => {
      for (const entry of pending.values()) entry.reject(new Error(`Diagnostic exited\n${logs}`));
      pending.clear();
    });
    const { url: origin } = await ready;
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(`${origin}/api/v1/accounts`)).status, 401);
    const token = jwt.sign({ sub: userId }, secret, { expiresIn: '15m' });
    const cash = async (key, status) => {
      const response = await fetch(`${origin}/api/v1/accounts/${accountId}/transactions`, {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': key },
        body: JSON.stringify({ type: 'CREDIT', amount: '10' }),
      });
      const envelope = await response.json();
      assert.equal(response.status, status, JSON.stringify(envelope));
      return envelope.data;
    };
    const key = randomUUID();
    const created = await cash(key, 201);
    assert.deepEqual(await cash(key, 200), created);
    const first = (await request('snapshot')).snapshot;
    assert.deepEqual(first.counters, { attempts: 2, committed: 2 });
    assert.equal(first.timings.account_lock_query.count, 2);
    assert.equal((await request('reset')).reset, true);
    const empty = (await request('snapshot')).snapshot;
    assert.deepEqual(empty.counters, {});
    assert.deepEqual(empty.timings, {});
    await cash(randomUUID(), 201);
    const second = (await request('snapshot')).snapshot;
    assert.deepEqual(second.counters, { attempts: 1, committed: 1 });
    assert.equal(first.counters.committed, 2);
    assert.equal((await db.query('SELECT current_balance::text AS balance FROM bank_accounts WHERE id=$1', [accountId])).rows[0].balance, '20');
    assert.equal((await request('unsupported')).error, 'UNKNOWN_COMMAND');
    const exited = once(child, 'exit');
    assert.equal((await request('close')).closed, true);
    const [code, signal] = await exited;
    assert.equal(code, 0); assert.equal(signal, null);
  } finally {
    for (const entry of pending.values()) entry.reject(new Error('Diagnostic test cleanup'));
    pending.clear();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    if (connected) {
      try {
        await db.query('BEGIN');
        await db.query('DELETE FROM financial_transactions WHERE account_id=$1', [accountId]);
        await db.query('DELETE FROM bank_accounts WHERE id=$1 AND user_id=$2', [accountId, userId]);
        await db.query('DELETE FROM users WHERE user_id=$1', [userId]);
        await db.query('COMMIT');
      } catch (error) { await db.query('ROLLBACK'); throw error; }
      finally { await db.end(); }
    } else await db.end();
  }
});
