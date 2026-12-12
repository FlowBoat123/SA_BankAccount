import { 
  UnitOfWorkPort, 
  MoneyMovementTransactionContext, 
  AccountSnapshot,
  CreateTransactionEntryInput,
  TransferRecord,
  TransactionEntryRecord  
} from '../../../src/modules/money-movement/application/ports/unit-of-work.port';

export class FakeUnitOfWork implements UnitOfWorkPort {
    public accountsDb = new Map<string, AccountSnapshot>();
    public transfersDb = new Map<string, TransferRecord>();
    public transactionsDb = new Map<string, TransactionEntryRecord>();
    private cashKeys = new Map<string, Map<string, string>>();

    async execute<T>(
        work: (ctx: MoneyMovementTransactionContext) => Promise<T>
    ): Promise<T> {
      const ctx: MoneyMovementTransactionContext = {
        accounts: {
          lockManyForUpdate: async (accountIds) => [...new Set(accountIds)].sort()
            .flatMap(id => {
              const account = this.accountsDb.get(id);
              return account ? [account] : [];
            }),
          lockForUpdate: async (accountId) => {
            return this.accountsDb.get(accountId) || null;
          },
          findByAccountNumber: async (accountNumber) => {
            for (const acc of this.accountsDb.values()) {
              if (acc.accountNumber === accountNumber) {
                return acc;
              }
            }
            return null;
          },
          updateBalance: async(accountId, newBalance) => {
            const acc = this.accountsDb.get(accountId);
            if (acc) {
              acc.currentBalance = newBalance;
            }
          },
          updateBalances: async (balances) => {
            // Same contract as Prisma: all accounts must exist, otherwise nothing changes.
            if (balances.some(({ accountId }) => !this.accountsDb.has(accountId))) {
              throw new Error('Account update count mismatch');
            }
            for (const { accountId, balance } of balances) {
              this.accountsDb.get(accountId)!.currentBalance = balance;
            }
          }
        },
        transactions: {
          findByAccountAndIdempotencyKey: async (accountId, idempotencyKey) => {
            const transactionId = this.cashKeys.get(accountId)?.get(idempotencyKey);
            return transactionId === undefined ? null : this.transactionsDb.get(transactionId) ?? null;
          },
          createMany: async (inputs) => {
            for (const input of inputs) {
              this.createTransactionEntry(input);
            }
          },
          create: async (input) => {
            return this.createTransactionEntry(input);
          }
        },
        transfers: {
          findBySourceAndIdempotencyKey: async (sourceAccountId, idempotencyKey) => {
            for (const transfer of this.transfersDb.values()) {
              if (transfer.sourceAccountId === sourceAccountId && transfer.idempotencyKey === idempotencyKey) {
                return transfer;
              }
            }
            return null;
          },
          create: async (input) => {
            const record: TransferRecord = {
              ...input, 
              id: 'tf' + Math.random(),
              status: 'COMPLETED',
              createdAt: new Date(),
              description: input.description ?? null
            };
            this.transfersDb.set(record.id, record);
            return record;
          }
        }
      }

      return await work(ctx);
    }

    private createTransactionEntry(input: CreateTransactionEntryInput): TransactionEntryRecord {
      const { idempotencyKey, ...entry } = input;
      const record: TransactionEntryRecord = {
        ...entry,
        id: 'tx-' + Math.random(),
        status: 'SUCCESS',
        createdAt: new Date(),
        transferId: input.transferId ?? null,
        description: input.description ?? null,
      };
      this.transactionsDb.set(record.id, record);
      if (idempotencyKey !== undefined) {
        let keys = this.cashKeys.get(input.accountId);
        if (!keys) {
          keys = new Map<string, string>();
          this.cashKeys.set(input.accountId, keys);
        }
        keys.set(idempotencyKey, record.id);
      }
      return record;
    }
}
