import { Money } from '../../../../common/domain/value-objects/money.value-object';
import { ValidationError } from '../../../../common/domain/errors/common.errors';
import {
  TransactionExecutionResult,
  TransactionType,
  UnitOfWorkPort,
} from '../ports/unit-of-work.port';
import {
  AccountClosedError,
  AccountNotFoundError,
  IdempotencyKeyReusedError,
  InsufficientFundsError,
} from '../../domain/errors';

export interface CashMovementCommand {
  accountId: string;
  userId: string;
  amount: string;
  description?: string;
  /** Must be supplied on the first request to protect subsequent retries. */
  idempotencyKey?: string;
}

const MAX_VND = 999_999_999_999_999_999n;

export async function executeCashMovement(
  unitOfWork: UnitOfWorkPort,
  command: CashMovementCommand,
  type: TransactionType,
): Promise<TransactionExecutionResult> {
  const key = command.idempotencyKey?.trim();
  if (key !== undefined && (key.length < 16 || key.length > 128)) {
    throw new ValidationError([
      { field: 'Idempotency-Key', reason: 'length_must_be_16_to_128' },
    ]);
  }

  return unitOfWork.execute(async ctx => {
    // Hold the account lock through lookup, balance update and ledger insertion.
    // A waiting request will see the first request's entry after it commits.
    const account = await ctx.accounts.lockForUpdate(command.accountId);
    if (!account || account.userId !== command.userId) {
      throw new AccountNotFoundError();
    }

    const amount = Money.fromString(command.amount, { allowZero: false });
    const normalizedAmount = amount.toDecimalString();
    const description = command.description ?? null;
    const referenceType = type === 'CREDIT' ? 'CASH_DEPOSIT' : 'CASH_WITHDRAWAL';

    if (key !== undefined) {
      const previous = await ctx.transactions.findByAccountAndIdempotencyKey(account.id, key);
      if (previous) {
        if (previous.transactionType !== type || previous.referenceType !== referenceType ||
            previous.amount !== normalizedAmount || previous.description !== description) {
          throw new IdempotencyKeyReusedError();
        }
        // Authorize before replay, but apply the active-account and balance
        // checks only to new movements. The original snapshot remains valid.
        return { transaction: previous, isReplay: true };
      }
    }

    if (account.status === 'CLOSED') throw new AccountClosedError();
    const current = Money.fromString(account.currentBalance);
    if (type === 'DEBIT' && !current.isGreaterThanOrEqual(amount)) {
      throw new InsufficientFundsError();
    }
    const next = type === 'CREDIT' ? current.add(amount) : current.subtract(amount);
    const newBalance = next.toDecimalString();
    if (BigInt(newBalance) > MAX_VND) {
      throw new ValidationError([{ field: 'amount', reason: 'amount_out_of_range' }]);
    }

    await ctx.accounts.updateBalance(account.id, newBalance);
    const transaction = await ctx.transactions.create({
      accountId: account.id,
      transactionType: type,
      referenceType,
      amount: normalizedAmount,
      balanceAfter: newBalance,
      description,
      idempotencyKey: key,
    });
    // The key is persisted with the ledger entry inside the same transaction.
    return { transaction, isReplay: false };
  });
}
