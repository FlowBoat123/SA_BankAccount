import { Prisma } from '@prisma/client';
import type { PrismaService } from '@src/infrastructure/prisma/prisma.service';
import { MoneyMovementTelemetry } from '@src/common/observability/money-movement-telemetry';
import { PrismaUnitOfWork } from '@src/modules/money-movement/infrastructure/persistence/prisma-unit-of-work';

jest.mock('@src/infrastructure/prisma', () => ({ PrismaService: class {} }));

describe('PrismaUnitOfWork telemetry (stubbed transaction)', () => {
  let telemetry: MoneyMovementTelemetry;
  let query: jest.Mock;
  let transaction: jest.Mock;
  let uow: PrismaUnitOfWork;

  beforeEach(() => {
    telemetry = new MoneyMovementTelemetry();
    query = jest.fn().mockResolvedValue([]);
    transaction = jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ $queryRaw: query }));
    uow = new PrismaUnitOfWork({ $transaction: transaction } as unknown as PrismaService, telemetry);
  });

  it('counts a commit only after the transaction resolves and records each phase', async () => {
    transaction.mockImplementation(async work => {
      const result = await work({ $queryRaw: query });
      expect(telemetry.snapshot().counters.committed).toBeUndefined();
      expect(telemetry.snapshot().timings.transaction_callback?.count).toBe(1);
      return result;
    });
    await expect(uow.execute(async () => 42)).resolves.toBe(42);
    const snapshot = telemetry.snapshot();
    expect(snapshot.counters).toEqual({ attempts: 1, committed: 1 });
    for (const name of ['transaction_start', 'transaction_callback', 'transaction_finish', 'transaction_attempt'] as const) {
      expect(snapshot.timings[name]?.count).toBe(1);
      expect(snapshot.timings[name]?.sumMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(snapshot.timings[name]?.maxMs)).toBe(true);
    }
  });

  it('records a callback failure as rejected without committing or retrying', async () => {
    const error = new Error('business failure');
    await expect(uow.execute(async () => { throw error; })).rejects.toBe(error);
    expect(transaction).toHaveBeenCalledTimes(1);
    const snapshot = telemetry.snapshot();
    expect(snapshot.counters).toEqual({ attempts: 1, rejected: 1 });
    expect(snapshot.timings.transaction_start?.count).toBe(1);
    expect(snapshot.timings.transaction_callback?.count).toBe(1);
    expect(snapshot.timings.transaction_finish?.count).toBe(1);
    expect(snapshot.timings.transaction_attempt?.count).toBe(1);
  });

  it('records a failure to start without inventing callback or finish timings', async () => {
    const error = new Error('connection lost before callback');
    transaction.mockRejectedValue(error);
    await expect(uow.execute(async () => 42)).rejects.toBe(error);
    const snapshot = telemetry.snapshot();
    expect(snapshot.counters).toEqual({ attempts: 1, rejected: 1 });
    expect(Object.keys(snapshot.timings)).toEqual(['transaction_attempt']);
  });

  it('distinguishes a rejected attempt, one retry and the final commit', async () => {
    const error = new Prisma.PrismaClientKnownRequestError('Transaction aborted', {
      code: 'P2034', clientVersion: 'test',
    });
    transaction.mockRejectedValueOnce(error);
    await expect(uow.execute(async () => 42)).resolves.toBe(42);
    expect(transaction).toHaveBeenCalledTimes(2);
    const snapshot = telemetry.snapshot();
    expect(snapshot.counters).toEqual({ attempts: 2, rejected: 1, retries: 1, committed: 1 });
    expect(snapshot.timings.transaction_attempt?.count).toBe(2);
    expect(snapshot.timings.transaction_callback?.count).toBe(1);
  });

  it('counts exhausted retries without counting a commit', async () => {
    transaction.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Transaction aborted', {
      code: 'P2034', clientVersion: 'test',
    }));
    await expect(uow.execute(async () => 42)).rejects.toMatchObject({
      errorCode: 'TRANSACTION_BUSY', httpStatus: 503,
    });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(telemetry.snapshot().counters).toEqual({ attempts: 2, rejected: 2, retries: 1, retry_exhausted: 1 });
    expect(telemetry.snapshot().timings.transaction_attempt?.count).toBe(2);
  });

  it('skips empty batches and binds distinct account IDs in one ordered locking query', async () => {
    const rows = [
      { id: 'a', userId: 'owner', currentBalance: '100', status: 'ACTIVE' },
      { id: 'b', userId: 'owner', currentBalance: '100', status: 'ACTIVE' },
    ];
    query.mockResolvedValue(rows);
    const locked = await uow.execute(async ctx => {
      expect(await ctx.accounts.lockManyForUpdate([])).toEqual([]);
      return ctx.accounts.lockManyForUpdate(['b', 'a', 'b']);
    });
    expect(locked).toEqual(rows);
    expect(query).toHaveBeenCalledTimes(1);
    const statement = query.mock.calls[0][0] as Prisma.Sql;
    expect(statement.values).toEqual(['a', 'b']);
    expect(statement.sql).toMatch(/ORDER BY id ASC\s+FOR UPDATE/);
    expect(telemetry.snapshot().timings.account_lock_query?.count).toBe(1);
  });

  it('records the locking-query duration even when the query fails', async () => {
    const error = new Error('locking query failed');
    query.mockRejectedValue(error);
    await expect(uow.execute(ctx => ctx.accounts.lockForUpdate('a'))).rejects.toBe(error);
    expect(telemetry.snapshot().timings.account_lock_query?.count).toBe(1);
    expect(telemetry.snapshot().counters).toEqual({ attempts: 1, rejected: 1 });
  });
});
