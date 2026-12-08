import { ValidationError } from '@src/common/domain/errors/common.errors';
import type { UnitOfWorkPort } from '@src/modules/money-movement/application/ports/unit-of-work.port';
import { DepositMoneyUseCase } from '@src/modules/money-movement/application/use-cases/deposit-money.use-case';
import type { CashMovementCommand } from '@src/modules/money-movement/application/use-cases/execute-cash-movement';
import { WithdrawMoneyUseCase } from '@src/modules/money-movement/application/use-cases/withdraw-money.use-case';
import {
  AccountClosedError,
  AccountNotFoundError,
  InsufficientFundsError,
} from '@src/modules/money-movement/domain/errors';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';

const command: CashMovementCommand = {
  accountId: 'account-1',
  userId: 'user-1',
  amount: '10',
  description: 'cash test',
  idempotencyKey: 'cash-idempotency-command-key',
};

function fixture(): FakeUnitOfWork {
  const uow = new FakeUnitOfWork();
  for (const id of ['account-1', 'account-2']) {
    uow.accountsDb.set(id, {
      id,
      userId: 'user-1',
      currentBalance: '100',
      status: 'ACTIVE',
    });
  }
  return uow;
}

describe.each([
  { name: 'deposit', UseCase: DepositMoneyUseCase, type: 'CREDIT', expectedBalance: '110' },
  { name: 'withdrawal', UseCase: WithdrawMoneyUseCase, type: 'DEBIT', expectedBalance: '90' },
])('$name idempotency', ({ UseCase, type, expectedBalance }) => {
  let uow: FakeUnitOfWork;
  let useCase: DepositMoneyUseCase | WithdrawMoneyUseCase;

  beforeEach(() => {
    uow = fixture();
    useCase = new UseCase(uow);
  });

  it('posts once, reports replay, and keeps execute() returning the original entry', async () => {
    const first = await useCase.executeWithResult(command);
    const replay = await useCase.executeWithResult(command);

    expect(first.isReplay).toBe(false);
    expect(replay).toEqual({ transaction: first.transaction, isReplay: true });
    await expect(useCase.execute(command)).resolves.toEqual(first.transaction);
    expect(first.transaction.transactionType).toBe(type);
    expect(first.transaction.balanceAfter).toBe(expectedBalance);
    expect(first.transaction).not.toHaveProperty('idempotencyKey');
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe(expectedBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });

  it.each([
    { amount: '11' },
    { description: 'changed description' },
    { description: '' },
  ])('rejects a reused key with changed content: %j', async change => {
    await useCase.execute(command);

    await expect(useCase.execute({ ...command, ...change })).rejects.toMatchObject({
      errorCode: 'IDEMPOTENCY_KEY_REUSED',
      httpStatus: 409,
    });
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe(expectedBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });

  it('rejects the same key reused for the opposite cash movement', async () => {
    await useCase.execute(command);
    const opposite = type === 'CREDIT'
      ? new WithdrawMoneyUseCase(uow)
      : new DepositMoneyUseCase(uow);

    await expect(opposite.execute(command)).rejects.toMatchObject({
      errorCode: 'IDEMPOTENCY_KEY_REUSED',
      httpStatus: 409,
    });
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe(expectedBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });

  it('allows the same key to identify independent requests on two owned accounts', async () => {
    const first = await useCase.executeWithResult(command);
    const second = await useCase.executeWithResult({ ...command, accountId: 'account-2' });

    expect(second.isReplay).toBe(false);
    expect(second.transaction.id).not.toBe(first.transaction.id);
    expect(uow.accountsDb.get('account-1')?.currentBalance).toBe(expectedBalance);
    expect(uow.accountsDb.get('account-2')?.currentBalance).toBe(expectedBalance);
    expect(uow.transactionsDb.size).toBe(2);
  });

  it('checks ownership before looking up or returning a stored transaction', async () => {
    const first = await useCase.execute(command);
    const lookup = jest.fn().mockResolvedValue(first);
    const guarded: UnitOfWorkPort = {
      execute: work => uow.execute(ctx => work({
        ...ctx,
        transactions: { ...ctx.transactions, findByAccountAndIdempotencyKey: lookup },
      })),
    };

    await expect(new UseCase(guarded).execute({ ...command, userId: 'another-user' }))
      .rejects.toThrow(AccountNotFoundError);
    expect(lookup).not.toHaveBeenCalled();
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe(expectedBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });

  it('replays the original snapshot after later writes and closure, but rejects a new key', async () => {
    const first = await useCase.execute(command);
    await new WithdrawMoneyUseCase(uow).execute({
      accountId: command.accountId,
      userId: command.userId,
      amount: expectedBalance,
    });
    uow.accountsDb.get(command.accountId)!.status = 'CLOSED';

    await expect(useCase.executeWithResult(command)).resolves.toEqual({
      transaction: first,
      isReplay: true,
    });
    await expect(useCase.execute({ ...command, idempotencyKey: 'another-valid-cash-key' }))
      .rejects.toThrow(AccountClosedError);
    expect(first.balanceAfter).toBe(expectedBalance);
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('0');
    expect(uow.transactionsDb.size).toBe(2);
  });

  it('treats every unkeyed call as a new movement', async () => {
    const { idempotencyKey, ...legacy } = command;
    const first = await useCase.executeWithResult(legacy);
    const second = await useCase.executeWithResult(legacy);

    expect(first.isReplay).toBe(false);
    expect(second.isReplay).toBe(false);
    expect(first.transaction.id).not.toBe(second.transaction.id);
    expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe(type === 'CREDIT' ? '120' : '80');
    expect(uow.transactionsDb.size).toBe(2);
  });

  it('trims keys consistently on both the first request and replay', async () => {
    const first = await useCase.execute({ ...command, idempotencyKey: `  ${command.idempotencyKey}  ` });

    await expect(useCase.executeWithResult(command)).resolves.toEqual({
      transaction: first,
      isReplay: true,
    });
    expect(uow.transactionsDb.size).toBe(1);
  });

  it('compares canonical amounts and normalizes an omitted description to null', async () => {
    const first = await useCase.execute({ ...command, amount: '00010', description: undefined });
    const replay = await useCase.executeWithResult({ ...command, description: undefined });

    expect(first.amount).toBe('10');
    expect(first.description).toBeNull();
    expect(replay).toEqual({ transaction: first, isReplay: true });
    expect(uow.transactionsDb.size).toBe(1);
  });

  it.each(['', '   ', 'x'.repeat(15), 'x'.repeat(129)])(
    'rejects an invalid supplied key without changing balances: %j', async idempotencyKey => {
      await expect(useCase.execute({ ...command, idempotencyKey })).rejects.toThrow(ValidationError);
      expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('100');
      expect(uow.transactionsDb.size).toBe(0);
    },
  );

  it.each([16, 128])('accepts a key with exactly %i characters', async length => {
    const cmd = { ...command, idempotencyKey: 'x'.repeat(length) };
    const first = await useCase.execute(cmd);

    await expect(useCase.executeWithResult(cmd)).resolves.toEqual({ transaction: first, isReplay: true });
    expect(uow.transactionsDb.size).toBe(1);
  });
});

it('does not reserve the key when a withdrawal fails for insufficient funds', async () => {
  const uow = fixture();
  const withdraw = new WithdrawMoneyUseCase(uow);
  const cmd = { ...command, amount: '110' };
  await expect(withdraw.execute(cmd)).rejects.toThrow(InsufficientFundsError);
  expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('100');
  expect(uow.transactionsDb.size).toBe(0);

  await new DepositMoneyUseCase(uow).execute({ accountId: command.accountId, userId: command.userId, amount: '10' });
  expect((await withdraw.executeWithResult(cmd)).isReplay).toBe(false);
  expect((await withdraw.executeWithResult(cmd)).isReplay).toBe(true);
  expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('0');
  expect(uow.transactionsDb.size).toBe(2);
});

it('does not reserve the key when a deposit would overflow NUMERIC(18,0)', async () => {
  const uow = fixture();
  uow.accountsDb.get(command.accountId)!.currentBalance = '999999999999999999';
  const deposit = new DepositMoneyUseCase(uow);
  const cmd = { ...command, amount: '1' };
  await expect(deposit.execute(cmd)).rejects.toThrow(ValidationError);
  expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('999999999999999999');
  expect(uow.transactionsDb.size).toBe(0);

  await new WithdrawMoneyUseCase(uow).execute({ accountId: command.accountId, userId: command.userId, amount: '1' });
  expect((await deposit.executeWithResult(cmd)).isReplay).toBe(false);
  expect((await deposit.executeWithResult(cmd)).isReplay).toBe(true);
  expect(uow.accountsDb.get(command.accountId)?.currentBalance).toBe('999999999999999999');
  expect(uow.transactionsDb.size).toBe(2);
});
