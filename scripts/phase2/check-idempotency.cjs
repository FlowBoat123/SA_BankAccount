// Before/after evidence for transfer replay with a reused Idempotency-Key.
//
// Runs the ORIGINAL transfer flow (c347c92, built by the baseline step into
// .phase2/baseline-dist) and the CURRENT flow (dist/) against the same test
// database, then writes idempotency-before-after.json.
//
// Prerequisites: npm run build; the baseline build in .phase2/baseline-dist;
// DATABASE_URL pointing to a database whose name ends in _test.
// Usage: node scripts/phase2/check-idempotency.cjs   (OUTPUT=<dir> to change the output folder)
require('reflect-metadata');
require('dotenv').config({ quiet: true });
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

const root = path.resolve(__dirname, '../..');
const useCasePath = 'modules/money-movement/application/use-cases/transfer-money.use-case';
const unitOfWorkPath = 'modules/money-movement/infrastructure/persistence/prisma-unit-of-work';

function loadFlow(distDir) {
  const dir = path.join(root, distDir);
  if (!fs.existsSync(path.join(dir, `${useCasePath}.js`))) {
    throw new Error(`Missing ${distDir}. Build it first (baseline: the step that prepares .phase2/baseline-dist).`);
  }
  const { TransferMoneyUseCase } = require(path.join(dir, useCasePath));
  const { PrismaUnitOfWork } = require(path.join(dir, unitOfWorkPath));
  return (prisma) => new TransferMoneyUseCase(new PrismaUnitOfWork(prisma));
}

const url = process.env.DATABASE_URL;
if (!url || !decodeURIComponent(new URL(url).pathname.slice(1)).endsWith('_test')) {
  throw new Error('Set DATABASE_URL to a dedicated PostgreSQL database ending in _test');
}
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
const userId = randomUUID();
const accountIds = [randomUUID(), randomUUID()];

async function seed() {
  await prisma.user.create({
    data: { id: userId, email: `replay-check-${userId}@example.test`, fullName: 'Replay check', passwordHash: 'unused' },
  });
  for (const id of accountIds) {
    await prisma.bankAccount.create({
      data: { id, userId, accountNumber: id.slice(0, 20), accountName: 'Replay check', accountType: 'PAYMENT', currentBalance: '100' },
    });
  }
}

async function cleanup() {
  await prisma.financialTransaction.deleteMany({ where: { accountId: { in: accountIds } } });
  await prisma.transfer.deleteMany({ where: { initiatedByUserId: userId } });
  await prisma.bankAccount.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
}

async function main() {
  const original = loadFlow('.phase2/baseline-dist')(prisma);
  const improved = loadFlow('dist')(prisma);
  await seed();
  try {
    const request = {
      sourceAccountId: accountIds[0],
      destinationAccountNumber: accountIds[1].slice(0, 20),
      initiatedByUserId: userId,
      amount: '10',
      idempotencyKey: randomUUID(),
    };
    const changed = { ...request, amount: '11' };

    await original.execute(request);

    // Original flow: a changed payload under the same key is silently treated as a replay.
    const baselineReplay = await original.execute(changed);
    assert.equal(baselineReplay.isReplay, true);

    // Current flow: the same changed payload is a 409 conflict.
    let improvedConflict;
    try {
      await improved.execute(changed);
    } catch (error) {
      improvedConflict = { errorCode: error.errorCode, httpStatus: error.httpStatus };
    }
    assert.deepEqual(improvedConflict, { errorCode: 'IDEMPOTENCY_KEY_REUSED', httpStatus: 409 });

    // Both flows still replay the identical request without writing again.
    const identicalReplay = await improved.execute(request);
    assert.equal(identicalReplay.isReplay, true);

    const balances = await prisma.bankAccount.findMany({ where: { id: { in: accountIds } }, select: { id: true, currentBalance: true } });
    const evidence = {
      baseline: {
        changedRequestAmount: changed.amount,
        returnedAmount: String(baselineReplay.transfer.amount),
        isReplay: baselineReplay.isReplay,
        problem: 'Changed payload silently treated as a replay of the original request',
      },
      improved: improvedConflict,
      identicalReplayAfterConflict: { isReplay: identicalReplay.isReplay, amount: String(identicalReplay.transfer.amount) },
      transferCount: await prisma.transfer.count({ where: { initiatedByUserId: userId } }),
      ledgerEntryCount: await prisma.financialTransaction.count({ where: { accountId: { in: accountIds } } }),
      balances: Object.fromEntries(balances.map((row) => [row.id === accountIds[0] ? 'source' : 'destination', row.currentBalance.toString()])),
    };
    assert.equal(evidence.transferCount, 1);
    assert.equal(evidence.ledgerEntryCount, 2);
    assert.deepEqual(evidence.balances, { source: '90', destination: '110' });

    const output = process.env.OUTPUT || path.join(root, 'docs/performance/phase2/results');
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, 'idempotency-before-after.json'), `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(evidence);
  } finally {
    await cleanup();
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
