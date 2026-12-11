import { Prisma, type FinancialTransaction } from '@prisma/client';
import type { PrismaService } from '@src/infrastructure/prisma/prisma.service';
import type { CreateTransactionEntryInput } from '@src/modules/money-movement/application/ports/unit-of-work.port';
import { PrismaUnitOfWork } from '@src/modules/money-movement/infrastructure/persistence/prisma-unit-of-work';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';

// Only the injected transaction stub is used; no PrismaService or DB is started.
jest.mock('@src/infrastructure/prisma', () => ({ PrismaService: class {} }));

const input: CreateTransactionEntryInput = {
  accountId: 'account-1',
  transactionType: 'CREDIT',
  referenceType: 'CASH_DEPOSIT',
  amount: '9007199254740993',
  balanceAfter: '999999999999999999',
  idempotencyKey: 'cash-idempotency-test-key',
};

const databaseRecord: FinancialTransaction = {
  ...input,
  id: 'transaction-1',
  transferId: null,
  amount: new Prisma.Decimal(input.amount),
  balanceAfter: new Prisma.Decimal(input.balanceAfter),
  status: 'COMPLETED',
  description: null,
  createdAt: new Date('2026-12-09T00:00:00.000Z'),
  idempotencyKey: input.idempotencyKey ?? null,
};

describe('Prisma cash idempotency persistence (stubbed transaction)', () => {
  let uow: PrismaUnitOfWork;
  let transactions: { create: jest.Mock; createMany: jest.Mock; findUnique: jest.Mock };

  beforeEach(() => {
    transactions = {
      create: jest.fn().mockResolvedValue(databaseRecord),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(databaseRecord),
    };
    const prisma = {
      $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
        work({ financialTransaction: transactions }),
    };
    uow = new PrismaUnitOfWork(prisma as unknown as PrismaService);
  });

  it('persists the key but returns exact VND strings without the internal key', async () => {
    const result = await uow.execute(ctx => ctx.transactions.create(input));

    expect(transactions.create).toHaveBeenCalledWith({ data: {
      ...input,
      transferId: null,
      description: null,
    } });
    const { idempotencyKey, ...expected } = databaseRecord;
    expect(result).toEqual({ ...expected, amount: input.amount, balanceAfter: input.balanceAfter });
    expect(result).not.toHaveProperty('idempotencyKey');
  });

  it('looks up the account/key pair and maps the stored snapshot without exposing its key', async () => {
    const result = await uow.execute(ctx =>
      ctx.transactions.findByAccountAndIdempotencyKey(input.accountId, input.idempotencyKey!),
    );

    expect(transactions.findUnique).toHaveBeenCalledWith({ where: {
      uq_cash_idempotency: { accountId: input.accountId, idempotencyKey: input.idempotencyKey },
    } });
    expect(result?.id).toBe(databaseRecord.id);
    expect(result?.amount).toBe(input.amount);
    expect(result?.balanceAfter).toBe(input.balanceAfter);
    expect(result?.createdAt).toEqual(databaseRecord.createdAt);
    expect(result).not.toHaveProperty('idempotencyKey');
  });

  it('returns null when no stored transaction matches', async () => {
    transactions.findUnique.mockResolvedValue(null);

    await expect(uow.execute(ctx =>
      ctx.transactions.findByAccountAndIdempotencyKey(input.accountId, 'unknown-key'),
    )).resolves.toBeNull();
  });

  it('writes NULL for legacy requests and preserves supplied keys in batch writes', async () => {
    const { idempotencyKey, ...legacy } = input;
    transactions.create.mockResolvedValue({ ...databaseRecord, idempotencyKey: null });

    await uow.execute(async ctx => {
      await ctx.transactions.create(legacy);
      await ctx.transactions.createMany([input, legacy]);
    });

    expect(transactions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ idempotencyKey: null }),
    });
    expect(transactions.createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ idempotencyKey }),
      expect.objectContaining({ idempotencyKey: null }),
    ] });
  });
});

describe('Fake cash idempotency persistence', () => {
  it('keeps the same key independent across accounts and returns null for missing pairs', async () => {
    const uow = new FakeUnitOfWork();
    const first = await uow.execute(ctx => ctx.transactions.create(input));
    const second = await uow.execute(ctx => ctx.transactions.create({ ...input, accountId: 'account-2' }));

    await expect(uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(
      'account-1', input.idempotencyKey!,
    ))).resolves.toEqual(first);
    await expect(uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(
      'account-2', input.idempotencyKey!,
    ))).resolves.toEqual(second);
    await expect(uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(
      'account-3', input.idempotencyKey!,
    ))).resolves.toBeNull();
    await expect(uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(
      'account-1', 'unknown-key',
    ))).resolves.toBeNull();
    expect(first).not.toHaveProperty('idempotencyKey');
    expect(second).not.toHaveProperty('idempotencyKey');
  });

  it('supports keyed batch writes and repeated unkeyed writes without leaking keys', async () => {
    const uow = new FakeUnitOfWork();
    const { idempotencyKey, ...legacy } = input;
    await uow.execute(async ctx => {
      await ctx.transactions.createMany([input]);
      await ctx.transactions.create(legacy);
      await ctx.transactions.create(legacy);
    });
    const found = await uow.execute(ctx => ctx.transactions.findByAccountAndIdempotencyKey(
      input.accountId, idempotencyKey!,
    ));

    expect(found?.amount).toBe(input.amount);
    expect(found?.balanceAfter).toBe(input.balanceAfter);
    expect(uow.transactionsDb.size).toBe(3);
    for (const record of uow.transactionsDb.values()) {
      expect(record).not.toHaveProperty('idempotencyKey');
    }
  });
});
