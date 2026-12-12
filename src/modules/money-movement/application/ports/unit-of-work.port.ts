export const UNIT_OF_WORK = Symbol("UNIT_OF_WORK");

export type TransactionType = "CREDIT" | "DEBIT";

export type TransactionReferenceType =
  | "OPENING_DEPOSIT"
  | "CASH_DEPOSIT"
  | "CASH_WITHDRAWAL"
  | "TRANSFER_IN"
  | "TRANSFER_OUT";

export interface AccountSnapshot {
  id: string;
  userId: string;
  currentBalance: string;
  status: "ACTIVE" | "CLOSED";
  accountNumber?: string;
}

export interface CreateTransactionEntryInput {
  accountId: string;
  transferId?: string | null;
  transactionType: TransactionType;
  referenceType: TransactionReferenceType;
  amount: string;
  balanceAfter: string;
  description?: string | null;
  /** Internal persistence key; never included in TransactionEntryRecord. */
  idempotencyKey?: string;
}

export interface TransactionEntryRecord {
  id: string;
  accountId: string;
  transferId: string | null;
  transactionType: TransactionType;
  referenceType: TransactionReferenceType;
  amount: string;
  balanceAfter: string;
  status: string;
  description: string | null;
  createdAt: Date;
}

export interface CreateTransferInput {
  sourceAccountId: string;
  destinationAccountId: string;
  initiatedByUserId: string;
  amount: string;
  description?: string | null;
  idempotencyKey: string;
}

export interface TransferRecord {
  id: string;
  sourceAccountId: string;
  destinationAccountId: string;
  initiatedByUserId: string;
  amount: string;
  description: string | null;
  idempotencyKey: string;
  status: string;
  createdAt: Date;
}

/** A new transfer plus the balances both accounts must have after it. */
export interface PostTransferInput extends CreateTransferInput {
  sourceBalance: string;
  destinationBalance: string;
}

export interface TransferExecutionResult {
  transfer: TransferRecord;
  isReplay: boolean;
}

export interface TransactionExecutionResult {
  transaction: TransactionEntryRecord;
  isReplay: boolean;
}

export interface MoneyMovementTransactionContext {
  accounts: {
    lockForUpdate(accountId: string): Promise<AccountSnapshot | null>;
    /** Lock distinct, immutable IDs in database ascending order in one query; missing rows are omitted. */
    lockManyForUpdate(accountIds: string[]): Promise<AccountSnapshot[]>;
    findByAccountNumber(accountNumber: string): Promise<AccountSnapshot | null>;
    updateBalance(accountId: string, newBalance: string): Promise<void>;
    /**
     * Writes several balances in one statement. The caller must already hold
     * the row locks of every account. Fails if any is missing.
     */
    updateBalances(balances: { accountId: string; balance: string }[]): Promise<void>;
  };

  transactions: {
    /** Account-scoped lookup. The caller must authorize ownership before replay. */
    findByAccountAndIdempotencyKey(
      accountId: string,
      idempotencyKey: string,
    ): Promise<TransactionEntryRecord | null>;
    create(input: CreateTransactionEntryInput): Promise<TransactionEntryRecord>;
    /** Inserts all entries in one statement; any constraint failure rejects the whole batch. */
    createMany(inputs: CreateTransactionEntryInput[]): Promise<void>;
  };

  transfers: {
    /**
     * Present only when compact writes are on (TRANSFER_COMPACT_WRITE=on).
     * Writes both balances, the transfer and both ledger entries in one
     * statement. The caller must already hold both account locks and have
     * checked funds. When absent, use updateBalances, create and createMany.
     */
    post?(input: PostTransferInput): Promise<TransferRecord>;

    findBySourceAndIdempotencyKey(
      sourceAccountId: string,
      idempotencyKey: string,
    ): Promise<TransferRecord | null>;

    create(input: CreateTransferInput): Promise<TransferRecord>;
  };
}

export interface UnitOfWorkPort {
  execute<T>(
    work: (ctx: MoneyMovementTransactionContext) => Promise<T>,
  ): Promise<T>;
}
