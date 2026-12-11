import type { Response } from 'express';
import { DepositMoneyUseCase } from '@src/modules/money-movement/application/use-cases/deposit-money.use-case';
import { GetTransactionFeedUseCase } from '@src/modules/money-movement/application/use-cases/get-transaction-feed.use-case';
import type { GetTransactionHistoryUseCase } from '@src/modules/money-movement/application/use-cases/get-transaction-history.use-case';
import { WithdrawMoneyUseCase } from '@src/modules/money-movement/application/use-cases/withdraw-money.use-case';
import { TransactionController } from '@src/modules/money-movement/presentation/http/transactions.controller';
import { CreateTransactionDto, TransactionTypeDto } from '@src/modules/money-movement/presentation/http/dto/create-transaction.dto';
import { FakeUnitOfWork } from '../../helpers/fakes/fake-unit-of-work';

const accountId = '81ed4895-3bc6-46c9-b7b2-c0e86b978a10';
const user = { sub: 'user-1' };
const key = 'cash-controller-test-key';

// These tests call the controller directly. Nest routing, guards, pipes and
// response envelopes are verified separately by HTTP tests.
describe.each([
  { type: TransactionTypeDto.CREDIT, firstBalance: '110', secondBalance: '120' },
  { type: TransactionTypeDto.DEBIT, firstBalance: '90', secondBalance: '80' },
])('cash controller: $type', ({ type, firstBalance, secondBalance }) => {
  const dto: CreateTransactionDto = { type, amount: '10', description: 'cash controller test' };
  let uow: FakeUnitOfWork;
  let controller: TransactionController;
  let response: { status: jest.Mock };
  let res: Response;

  beforeEach(() => {
    uow = new FakeUnitOfWork();
    uow.accountsDb.set(accountId, {
      id: accountId,
      userId: user.sub,
      currentBalance: '100',
      status: 'ACTIVE',
    });
    controller = new TransactionController(
      new DepositMoneyUseCase(uow),
      new WithdrawMoneyUseCase(uow),
      { execute: jest.fn() } as unknown as GetTransactionHistoryUseCase,
      new GetTransactionFeedUseCase({
        findAccountOwner: jest.fn(),
        findTransactionFeed: jest.fn(),
      }),
    );
    response = { status: jest.fn().mockReturnThis() };
    res = response as unknown as Response;
  });

  it('sets 201 for creation and 200 for replay while returning the original entry', async () => {
    const first = await controller.createTransaction(accountId, dto, user, `  ${key}  `, res);
    expect(response.status).toHaveBeenCalledTimes(1);
    expect(response.status).toHaveBeenLastCalledWith(201);
    response.status.mockClear();

    const replay = await controller.createTransaction(accountId, dto, user, key, res);
    expect(response.status).toHaveBeenCalledTimes(1);
    expect(response.status).toHaveBeenLastCalledWith(200);
    expect(replay).toEqual(first);
    expect(first.transactionType).toBe(type);
    expect(first.balanceAfter).toBe(firstBalance);
    expect(first).not.toHaveProperty('idempotencyKey');
    expect(first).not.toHaveProperty('isReplay');
    expect(first).not.toHaveProperty('transaction');
    expect(uow.accountsDb.get(accountId)?.currentBalance).toBe(firstBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });

  it('keeps an omitted key optional and returns 201 for each new movement', async () => {
    const first = await controller.createTransaction(accountId, dto, user, undefined, res);
    const second = await controller.createTransaction(accountId, dto, user, undefined, res);

    expect(response.status.mock.calls).toEqual([[201], [201]]);
    expect(first.id).not.toBe(second.id);
    expect(second.balanceAfter).toBe(secondBalance);
    expect(uow.accountsDb.get(accountId)?.currentBalance).toBe(secondBalance);
    expect(uow.transactionsDb.size).toBe(2);
  });

  it('propagates conflict, key validation and ownership errors without setting a success status', async () => {
    await controller.createTransaction(accountId, dto, user, key, res);
    response.status.mockClear();

    await expect(controller.createTransaction(accountId, { ...dto, amount: '11' }, user, key, res))
      .rejects.toMatchObject({ errorCode: 'IDEMPOTENCY_KEY_REUSED', httpStatus: 409 });
    await expect(controller.createTransaction(accountId, dto, user, 'short', res))
      .rejects.toMatchObject({ errorCode: 'VALIDATION_ERROR', httpStatus: 400 });
    await expect(controller.createTransaction(accountId, dto, { sub: 'another-user' }, key, res))
      .rejects.toMatchObject({ errorCode: 'ACCOUNT_NOT_FOUND', httpStatus: 404 });

    expect(response.status).not.toHaveBeenCalled();
    expect(uow.accountsDb.get(accountId)?.currentBalance).toBe(firstBalance);
    expect(uow.transactionsDb.size).toBe(1);
  });
});
