import { describe, beforeEach, it, expect } from '@jest/globals';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';
import { TransferMoneyUseCase } from '@src/modules/money-movement/application/use-cases/transfer-money.use-case';
import { InsufficientFundsError, AccountNotFoundError, AccountClosedError } from '@src/modules/money-movement/domain/errors';
import { UnitOfWorkPort } from '@src/modules/money-movement/application/ports/unit-of-work.port';

describe('TransferMoneyUseCase (Unit Tests)', () => {
  let fakeUnitOfWork: FakeUnitOfWork;
  let useCase: TransferMoneyUseCase;

  beforeEach(() => {
    fakeUnitOfWork = new FakeUnitOfWork();
    useCase = new TransferMoneyUseCase(fakeUnitOfWork);

    fakeUnitOfWork.accountsDb.set('ACCOUNT_A', {
      id: 'ACCOUNT_A',
      userId: 'User_1',
      accountNumber: 'ACC_NUM_A',
      currentBalance: '50000',
      status: 'ACTIVE',
    });

    fakeUnitOfWork.accountsDb.set('ACCOUNT_B', {
      id: 'ACCOUNT_B',
      userId: 'User_2',
      accountNumber: 'ACC_NUM_B',
      currentBalance: '0',
      status: 'ACTIVE',
    });
  });

  it('should reject when balance is insufficient (InsufficientFundsError)', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '100000',
      idempotencyKey: 'idem-key-123',
      initiatedByUserId: 'User_1',
    };

    await expect(useCase.execute(request)).rejects.toThrow(InsufficientFundsError);
  });

  it('should reject when initiatedByUserId does not own source account (AccountNotFoundError)', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '10000',
      idempotencyKey: 'idem-key-456',
      initiatedByUserId: 'Wrong_Attacker_User',
    };

    await expect(useCase.execute(request)).rejects.toThrow(AccountNotFoundError);
  });

  it('should successfully transfer and handle idempotency replay', async () => {
    const request = {
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '20000',
      idempotencyKey: 'idem-key-unique',
      initiatedByUserId: 'User_1',
    };

    const result1 = await useCase.execute(request);
    expect(result1.isReplay).toBe(false);
    expect(result1.transfer.amount).toBe('20000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('30000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')?.currentBalance).toBe('20000');

    const result2 = await useCase.execute(request);
    expect(result2.isReplay).toBe(true);
    expect(result2.transfer.id).toBe(result1.transfer.id);
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')?.currentBalance).toBe('30000');
  });

  it('writes both balances in one call and both ledger entries in one call', async () => {
    const calls: string[] = [];
    const counting: UnitOfWorkPort = {
      execute: (work) => fakeUnitOfWork.execute((ctx) => work({
        ...ctx,
        accounts: {
          ...ctx.accounts,
          updateBalance: (...args) => { calls.push('updateBalance'); return ctx.accounts.updateBalance(...args); },
          updateBalances: (...args) => { calls.push('updateBalances'); return ctx.accounts.updateBalances(...args); },
        },
        transactions: {
          ...ctx.transactions,
          create: (...args) => { calls.push('create'); return ctx.transactions.create(...args); },
          createMany: (...args) => { calls.push('createMany'); return ctx.transactions.createMany(...args); },
        },
      })),
    };

    await new TransferMoneyUseCase(counting).execute({
      sourceAccountId: 'ACCOUNT_A',
      destinationAccountNumber: 'ACC_NUM_B',
      amount: '1000',
      idempotencyKey: 'batched-writes',
      initiatedByUserId: 'User_1',
    });

    expect(calls).toEqual(['updateBalances', 'createMany']);
    const entries = [...fakeUnitOfWork.transactionsDb.values()];
    expect(entries.map((entry) => [entry.accountId, entry.transactionType, entry.balanceAfter]).sort())
      .toEqual([['ACCOUNT_A', 'DEBIT', '49000'], ['ACCOUNT_B', 'CREDIT', '1000']]);
  });

  it('locks both accounts once and resolves the source by ID when the source sorts last', async () => {
    fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance = '1000';
    const calls: string[] = [];
    const counting: UnitOfWorkPort = {
      execute: work => fakeUnitOfWork.execute(ctx => work({
        ...ctx,
        accounts: {
          ...ctx.accounts,
          lockForUpdate: accountId => {
            calls.push('single');
            return ctx.accounts.lockForUpdate(accountId);
          },
          lockManyForUpdate: accountIds => {
            calls.push('many');
            expect(accountIds).toEqual(['ACCOUNT_B', 'ACCOUNT_A']);
            return ctx.accounts.lockManyForUpdate(accountIds);
          },
        },
      })),
    };
    await new TransferMoneyUseCase(counting).execute({
      sourceAccountId: 'ACCOUNT_B', destinationAccountNumber: 'ACC_NUM_A',
      amount: '1000', idempotencyKey: 'reverse-source-lock', initiatedByUserId: 'User_2',
    });
    expect(calls).toEqual(['many']);
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('51000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  const request = {
    sourceAccountId: 'ACCOUNT_A',
    destinationAccountNumber: 'ACC_NUM_B',
    amount: '50000',
    idempotencyKey: 'closed-account-replay',
    initiatedByUserId: 'User_1',
  };

  it('returns 404 for a closed destination without changing balances or history', async () => {
    fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.status = 'CLOSED';

    await expect(useCase.execute(request)).rejects.toMatchObject({
      errorCode: 'ACCOUNT_NOT_FOUND',
      httpStatus: 404,
    });
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('50000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.transfersDb.size).toBe(0);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(0);
  });

  it('replays a completed transfer after the source closes without writing again', async () => {
    const original = await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute(request)).resolves.toEqual({
      transfer: original.transfer,
      isReplay: true,
    });
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('50000');
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  it('still rejects a new key when the source is closed', async () => {
    await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute({
      ...request, idempotencyKey: 'new-key',
    })).rejects.toThrow(AccountClosedError);
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  it.each([
    ['amount', { amount: '50001' }],
    ['destination', { destinationAccountNumber: 'ACC_NUM_C' }],
    ['description', { description: 'different' }],
  ])('rejects the same key with a different %s without writing again', async (_field, change) => {
    fakeUnitOfWork.accountsDb.set('ACCOUNT_C', {
      id: 'ACCOUNT_C', userId: 'User_3', accountNumber: 'ACC_NUM_C', currentBalance: '0', status: 'ACTIVE',
    });
    await useCase.execute(request);

    await expect(useCase.execute({ ...request, ...change })).rejects.toMatchObject({
      errorCode: 'IDEMPOTENCY_KEY_REUSED',
      httpStatus: 409,
    });
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_B')!.currentBalance).toBe('50000');
    expect(fakeUnitOfWork.accountsDb.get('ACCOUNT_C')!.currentBalance).toBe('0');
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });

  it('treats an omitted description and an explicit null as the same payload', async () => {
    const original = await useCase.execute(request);

    await expect(useCase.execute({ ...request, description: undefined })).resolves.toEqual({
      transfer: original.transfer,
      isReplay: true,
    });
  });

  it('does not expose a previous transfer to someone who does not own the source', async () => {
    await useCase.execute(request);
    fakeUnitOfWork.accountsDb.get('ACCOUNT_A')!.status = 'CLOSED';

    await expect(useCase.execute({
      ...request, initiatedByUserId: 'Wrong_Attacker_User',
    })).rejects.toMatchObject({
      errorCode: 'ACCOUNT_NOT_FOUND',
      httpStatus: 404,
    });
    expect(fakeUnitOfWork.transfersDb.size).toBe(1);
    expect(fakeUnitOfWork.transactionsDb.size).toBe(2);
  });
});
