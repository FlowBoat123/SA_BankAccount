const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');

const openingBalance = 1000000000n;
const transferAmount = 1000;

async function seed(db) {
  const user = randomUUID();
  const email = 'transfer-' + user + '@example.test';
  const accounts = Array.from({ length: 20 }, (_, index) => ({
    id: randomUUID(),
    number: 'T' + user.replaceAll('-', '').slice(0, 15) + String(index).padStart(2, '0'),
  }));
  await db.query('BEGIN');
  try {
    await db.query(
      'INSERT INTO users(user_id, email, full_name, password_hash, updated_at) VALUES ($1, $2, $3, $4, now())',
      [user, email, 'Transfer benchmark', 'benchmark-fixture'],
    );
    await db.query(
      "INSERT INTO bank_accounts(id, user_id, account_number, account_name, account_type, current_balance, updated_at) " +
      "SELECT id, $1, number, 'Transfer benchmark', 'PAYMENT', $2, now() FROM unnest($3::text[], $4::text[]) AS account(id, number)",
      [user, openingBalance.toString(), accounts.map(account => account.id), accounts.map(account => account.number)],
    );
    await db.query(
      "INSERT INTO financial_transactions(id, account_id, transaction_type, reference_type, amount, balance_after) " +
      "SELECT gen_random_uuid()::text, id, 'CREDIT', 'OPENING_DEPOSIT', $2, $2 FROM unnest($1::text[]) AS account(id)",
      [accounts.map(account => account.id), openingBalance.toString()],
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  return { user, email, accounts };
}

function requestFor(fixture, scenario, worker, sequence) {
  const pair = scenario === 'hot' ? 0 : worker % (fixture.accounts.length / 2);
  const [source, destination] = fixture.accounts.slice(pair * 2, pair * 2 + 2);
  return { key: fixture.user + '-' + sequence, source, destination };
}

function accessToken(fixture, secret) {
  return jwt.sign({ sub: fixture.user, email: fixture.email }, secret, { expiresIn: '2h' });
}

async function reconcile(db, fixture, requests) {
  const { rows: transfers } = await db.query(
    'SELECT id, idempotency_key, source_account_id, destination_account_id, amount, status FROM transfers WHERE initiated_by_user_id = $1',
    [fixture.user],
  );
  const { rows: ledger } = await db.query(
    'SELECT account_id, transfer_id, transaction_type, reference_type, amount, balance_after ' +
    'FROM financial_transactions WHERE account_id = ANY($1)',
    [fixture.accounts.map(account => account.id)],
  );
  const { rows: balances } = await db.query('SELECT id, current_balance FROM bank_accounts WHERE user_id = $1', [fixture.user]);
  const balancesById = new Map(fixture.accounts.map(account => [account.id, openingBalance]));
  const entries = new Map();
  let openingEntries = 0;
  for (const row of ledger) {
    if (row.reference_type === 'OPENING_DEPOSIT') {
      assert.equal(BigInt(row.amount), openingBalance, 'Opening amount changed');
      assert.equal(BigInt(row.balance_after), openingBalance, 'Opening balance changed');
      openingEntries++;
      continue;
    }
    const key = row.transfer_id + ':' + row.transaction_type;
    assert.ok(!entries.has(key), 'Duplicate transfer ledger entry');
    entries.set(key, row);
  }
  assert.equal(openingEntries, fixture.accounts.length, 'Opening ledger count');
  let unconfirmedCommits = 0;
  const matched = new Set();
  for (const transfer of transfers) {
    const request = requests.get(transfer.idempotency_key);
    assert.ok(request && request.outcome !== 'rejected', 'Unexpected committed transfer ' + transfer.idempotency_key);
    assert.ok(!matched.has(transfer.idempotency_key), 'Duplicate committed transfer');
    matched.add(transfer.idempotency_key);
    assert.equal(transfer.source_account_id, request.source.id);
    assert.equal(transfer.destination_account_id, request.destination.id);
    assert.equal(transfer.status, 'COMPLETED');
    assert.equal(Number(transfer.amount), transferAmount);
    if (request.outcome === 'unconfirmed') unconfirmedCommits++;
    for (const [type, reference, id, sign] of [
      ['DEBIT', 'TRANSFER_OUT', request.source.id, -1n],
      ['CREDIT', 'TRANSFER_IN', request.destination.id, 1n],
    ]) {
      const key = transfer.id + ':' + type;
      const entry = entries.get(key);
      assert.equal(entry?.account_id, id, 'Ledger account must match the transfer');
      assert.equal(entry.reference_type, reference);
      assert.equal(Number(entry.amount), transferAmount);
      assert.ok(BigInt(entry.balance_after) >= 0n, 'Negative ledger balance');
      entries.delete(key);
      balancesById.set(id, balancesById.get(id) + sign * BigInt(transferAmount));
    }
  }
  for (const [key, request] of requests) {
    if (request.outcome === 'accepted') assert.ok(matched.has(key), 'API acknowledged a missing transfer: ' + key);
  }
  assert.equal(entries.size, 0, 'Orphaned transfer ledger entry');
  assert.equal(balances.length, fixture.accounts.length);
  for (const row of balances) {
    const actual = BigInt(row.current_balance);
    assert.ok(actual >= 0n, 'Negative account balance');
    assert.equal(actual, balancesById.get(row.id), 'Account balance diverged from the ledger');
  }
  return { committed: transfers.length, unconfirmedCommits, balancesVerified: balances.length };
}

async function cleanup(db, fixture) {
  if (!fixture) return;
  await db.query('BEGIN');
  try {
    await db.query('DELETE FROM financial_transactions WHERE account_id = ANY($1)', [fixture.accounts.map(account => account.id)]);
    await db.query('DELETE FROM transfers WHERE initiated_by_user_id = $1', [fixture.user]);
    await db.query('DELETE FROM bank_accounts WHERE user_id = $1', [fixture.user]);
    await db.query('DELETE FROM users WHERE user_id = $1', [fixture.user]);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

module.exports = { accessToken, cleanup, reconcile, requestFor, seed, transferAmount };
