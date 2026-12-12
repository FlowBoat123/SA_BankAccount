import { describe, beforeEach, it, expect, jest } from '@jest/globals';
import { Prisma } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '@src/infrastructure/prisma/prisma.service';
import { MoneyMovementTelemetry } from '@src/common/observability/money-movement-telemetry';
import { PrismaUnitOfWork } from '@src/modules/money-movement/infrastructure/persistence/prisma-unit-of-work';
import { TransferMoneyUseCase } from '@src/modules/money-movement/application/use-cases/transfer-money.use-case';
import { InsufficientFundsError } from '@src/modules/money-movement/domain/errors';
import type {
  MoneyMovementTransactionContext,
  PostTransferInput,
  TransferRecord,
  UnitOfWorkPort,
} from '@src/modules/money-movement/application/ports/unit-of-work.port';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';

jest.mock('@src/infrastructure/prisma', () => ({ PrismaService: class {} }));

const createdAt = new Date('2026-12-10T00:00:00.000Z');
const postedTransfer: TransferRecord = {
  id: 'TRANSFER_1',
  sourceAccountId: 'ACCOUNT_A',
  destinationAccountId: 'ACCOUNT_B',
  initiatedByUserId: 'User_1',
  amount: '1000',
  description: null,
  idempotencyKey: 'compact-key',
  status: 'COMPLETED',
  createdAt,
};

describe('TransferMoneyUseCase with compact writes (fake unit of work)', () => {
  let fake: FakeUnitOfWork;
  let calls: string[];
  let post: jest.Mock<(input: PostTransferInput) => Promise<TransferRecord>>;
  let compact: UnitOfWorkPort;

  beforeEach(() => {
    fake = new FakeUnitOfWork();
    fake.accountsDb.set('ACCOUNT_A', {
      id: 'ACCOUNT_A', userId: 'User_1', accountNumber: 'ACC_NUM_A', currentBalance: '50000', status: 'ACTIVE',
    });
    fake.accountsDb.set('ACCOUNT_B', {
      id: 'ACCOUNT_B', userId: 'User_2', accountNumber: 'ACC_NUM_B', currentBalance: '0', status: 'ACTIVE',
    });
    calls = [];
    post = jest.fn(async () => postedTransfer);
    // Same context as the fake, plus post; every batch write is recorded if called.
    compact = {
      execute: (work) => fake.execute((ctx) => work({
        ...ctx,
        accounts: {
          ...ctx.accounts,
          updateBalances: (...args) => { calls.push('updateBalances'); return ctx.accounts.updateBalances(...args); },
        },
        transactions: {
          ...ctx.transactions,
          createMany: (...args) => { calls.push('createMany'); return ctx.transactions.createMany(...args); },
        },
        transfers: {
          ...ctx.transfers,
          create: (...args) => { calls.push('create'); return ctx.transfers.create(...args); },
          post,
        },
      })),
    };
  });

  const command = (overrides = {}) => ({
    sourceAccountId: 'ACCOUNT_A',
    destinationAccountNumber: 'ACC_NUM_B',
    initiatedByUserId: 'User_1',
    amount: '1000',
    idempotencyKey: 'compact-key',
    ...overrides,
  });

  it('posts once with the computed balances instead of the three batch writes', async () => {
    const result = await new TransferMoneyUseCase(compact).execute(command());

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountId: 'ACCOUNT_B',
      initiatedByUserId: 'User_1',
      amount: '1000',
      idempotencyKey: 'compact-key',
      description: null,
      sourceBalance: '49000',
      destinationBalance: '1000',
    });
    expect(calls).toEqual([]);
    expect(result).toEqual({ transfer: postedTransfer, isReplay: false });
  });

  it('does not post for a replay or a transfer rejected by the checks', async () => {
    fake.transfersDb.set(postedTransfer.id, { ...postedTransfer });
    const replay = await new TransferMoneyUseCase(compact).execute(command());
    expect(replay.isReplay).toBe(true);

    await expect(new TransferMoneyUseCase(compact).execute(command({ amount: '50001', idempotencyKey: 'other-key' })))
      .rejects.toThrow(InsufficientFundsError);

    expect(post).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe('PrismaUnitOfWork write mode (stubbed transaction)', () => {
  let telemetry: MoneyMovementTelemetry;
  let tx: {
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    transfer: { create: jest.Mock };
    financialTransaction: { createMany: jest.Mock };
  };

  const config = (value?: string) => ({ get: () => value }) as unknown as ConfigService;
  const unitOfWork = (mode?: string) => new PrismaUnitOfWork(
    { $transaction: async (work: (client: unknown) => Promise<unknown>) => work(tx) } as unknown as PrismaService,
    telemetry,
    mode === undefined ? undefined : config(mode),
  );
  const input: PostTransferInput = {
    sourceAccountId: 'ACCOUNT_A',
    destinationAccountId: 'ACCOUNT_B',
    initiatedByUserId: 'User_1',
    amount: '1000',
    idempotencyKey: 'compact-key',
    description: null,
    sourceBalance: '49000',
    destinationBalance: '1000',
  };

  beforeEach(() => {
    telemetry = new MoneyMovementTelemetry();
    tx = {
      $queryRaw: jest.fn(async () => [{
        id: 'TRANSFER_1', amount: '1000', description: null, status: 'COMPLETED', createdAt, entries: 2,
      }]),
      $executeRaw: jest.fn(async () => 2),
      transfer: {
        create: jest.fn(async () => ({ ...postedTransfer, amount: new Prisma.Decimal('1000') })),
      },
      financialTransaction: { createMany: jest.fn(async () => ({ count: 2 })) },
    };
  });

  it.each([
    ['no config (tests)', undefined, false],
    ['TRANSFER_COMPACT_WRITE=off', 'off', false],
    ['TRANSFER_COMPACT_WRITE=on', 'on', true],
  ])('offers post only in compact mode: %s', async (_name, mode, expected) => {
    const hasPost = await unitOfWork(mode).execute(async (ctx: MoneyMovementTransactionContext) =>
      typeof ctx.transfers.post === 'function');
    expect(hasPost).toBe(expected);
  });

  it('compact mode sends one statement and records one transfer write', async () => {
    const transfer = await unitOfWork('on').execute((ctx) => ctx.transfers.post!(input));

    expect(transfer).toEqual(postedTransfer);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.transfer.create).not.toHaveBeenCalled();
    expect(tx.financialTransaction.createMany).not.toHaveBeenCalled();
    expect(telemetry.snapshot().timings.transfer_write?.count).toBe(1);
  });

  it('batch mode records one transfer write per statement and returns the amount as a string', async () => {
    const transfer = await unitOfWork('off').execute(async (ctx) => {
      await ctx.accounts.updateBalances([
        { accountId: 'ACCOUNT_A', balance: '49000' },
        { accountId: 'ACCOUNT_B', balance: '1000' },
      ]);
      const created = await ctx.transfers.create(input);
      await ctx.transactions.createMany([
        { accountId: 'ACCOUNT_A', transferId: created.id, transactionType: 'DEBIT', referenceType: 'TRANSFER_OUT', amount: '1000', balanceAfter: '49000' },
        { accountId: 'ACCOUNT_B', transferId: created.id, transactionType: 'CREDIT', referenceType: 'TRANSFER_IN', amount: '1000', balanceAfter: '1000' },
      ]);
      return created;
    });

    // Same shape as compact mode: a Prisma Decimal would compare unequal.
    expect(transfer).toEqual(postedTransfer);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(telemetry.snapshot().timings.transfer_write?.count).toBe(3);
  });

  it('times a failed compact write and lets the error roll the transaction back', async () => {
    const failure = new Error('constraint violated');
    tx.$queryRaw.mockImplementation(async () => { throw failure; });

    await expect(unitOfWork('on').execute((ctx) => ctx.transfers.post!(input))).rejects.toBe(failure);
    expect(telemetry.snapshot().timings.transfer_write?.count).toBe(1);
    expect(telemetry.snapshot().counters).toEqual({ attempts: 1, rejected: 1 });
  });

  it('rejects when the statement did not write both accounts and both entries', async () => {
    tx.$queryRaw.mockImplementation(async () => []);

    await expect(unitOfWork('on').execute((ctx) => ctx.transfers.post!(input)))
      .rejects.toThrow('Transfer was not posted');
  });
});
