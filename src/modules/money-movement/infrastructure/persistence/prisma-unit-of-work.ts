import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { performance } from "node:perf_hooks";
import { MoneyMovementTelemetry } from "@src/common/observability/money-movement-telemetry";
import { Prisma } from "@prisma/client";
import type { FinancialTransaction, Transfer } from "@prisma/client";
import { PrismaService } from "@src/infrastructure/prisma";
import { TransactionBusyError } from "../../domain/errors";
import {
  AccountSnapshot,
  CreateTransactionEntryInput,
  CreateTransferInput,
  MoneyMovementTransactionContext,
  PostTransferInput,
  TransactionEntryRecord,
  TransferRecord,
  UnitOfWorkPort,
} from "../../application/ports/unit-of-work.port";
import { postTransfer } from "./post-transfer";


type PrismaTx = Prisma.TransactionClient;

/** One original attempt plus at most one retry. */
const MAX_ATTEMPTS = 2;

/**
 * True only for errors where PostgreSQL/Prisma guarantees nothing was committed:
 * - P2034: write conflict or deadlock, the database aborted the transaction.
 * - P2028 on an expired interactive transaction: Prisma rolled it back and
 *   refused to run further queries or the commit.
 * Other P2028 messages (e.g. failing to start, or "already committed") are
 * not proof of rollback and are not retried.
 */
function isCertainlyAborted(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  if (error.code !== "P2028") return false;
  const text = `${error.message} ${String(error.meta?.error ?? "")}`;
  return /expired transaction/i.test(text);
}

interface RawAccountLockRow {
  id: string;
  userId: string;
  currentBalance: string;
  status: "ACTIVE" | "CLOSED";
}

@Injectable()
export class PrismaUnitOfWork implements UnitOfWorkPort {
  /** TRANSFER_COMPACT_WRITE=on; without a config (tests) transfers use batch writes. */
  private readonly compactWrite: boolean;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly telemetry: MoneyMovementTelemetry = new MoneyMovementTelemetry(),
    @Optional() config?: ConfigService,
  ) {
    this.compactWrite = config?.get<string>("TRANSFER_COMPACT_WRITE") === "on";
  }

  async execute<T>(
    work: (ctx: MoneyMovementTransactionContext) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const start = performance.now();
      let settled = start;
      let callbackEnd: number | undefined;
      this.telemetry.increment('attempts');
      try {
        const result = await this.prisma.$transaction(async (tx) => {
          const entered = performance.now();
          // Pool acquisition, BEGIN and adapter overhead, not pure pool wait.
          this.telemetry.observe('transaction_start', entered - start);
          const ctx = this.buildContext(tx);
          try {
            return await work(ctx);
          } finally {
            callbackEnd = performance.now();
            this.telemetry.observe('transaction_callback', callbackEnd - entered);
          }
        });
        settled = performance.now();
        // Counts committed transactions, including successful read-only replay.
        this.telemetry.increment('committed');
        return result;
      } catch (error) {
        settled = performance.now();
        // A rejected attempt is not proof of rollback for ambiguous commit or
        // transport errors. The existing retry policy remains authoritative.
        this.telemetry.increment('rejected');
        // Retry only when the error proves this attempt was rolled back. Never
        // retry constraint, business, connection or commit-ambiguous errors:
        // the first attempt may have committed and a retry could move money twice.
        if (!isCertainlyAborted(error)) throw error;
        if (attempt >= MAX_ATTEMPTS) {
          this.telemetry.increment('retry_exhausted');
          throw new TransactionBusyError();
        }
        this.telemetry.increment('retries');
        // Short jitter so the retry does not rejoin the same hot-row queue at once.
        await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 30));
      } finally {
        // Capture settlement before retry backoff so jitter is not included.
        this.telemetry.observe('transaction_attempt', settled - start);
        if (callbackEnd !== undefined) {
          this.telemetry.observe('transaction_finish', settled - callbackEnd);
        }
      }
    }
  }

  private buildContext(tx: PrismaTx): MoneyMovementTransactionContext {
    return {
      accounts: {
        lockManyForUpdate: async (accountIds): Promise<AccountSnapshot[]> => {
          const ids = [...new Set(accountIds)].sort();
          if (ids.length === 0) return [];
          const start = performance.now();
          try {
            // Sort immutable IDs before PostgreSQL acquires the row locks.
            return await tx.$queryRaw<RawAccountLockRow[]>(Prisma.sql`
              SELECT id, user_id AS "userId", current_balance::text AS "currentBalance", status
              FROM bank_accounts
              WHERE id IN (${Prisma.join(ids)})
              ORDER BY id ASC
              FOR UPDATE
            `);
          } finally {
            this.telemetry.observe('account_lock_query', performance.now() - start);
          }
        },
        lockForUpdate: async (
          accountId: string,
        ): Promise<AccountSnapshot | null> => {
          const start = performance.now();
          try {
            const rows = await tx.$queryRaw<RawAccountLockRow[]>(
              Prisma.sql`
                SELECT id, user_id AS "userId", current_balance::text AS "currentBalance", status
                FROM bank_accounts
                WHERE id = ${accountId}
                FOR UPDATE
              `,
            );
            return rows[0] ?? null;
          } finally {
            // SQL execution + row-lock wait + adapter overhead, not pure lock wait.
            this.telemetry.observe('account_lock_query', performance.now() - start);
          }
        },

        findByAccountNumber: async (
          accountNumber: string,
        ): Promise<AccountSnapshot | null> => {
          const acc = await tx.bankAccount.findUnique({
            where: { accountNumber },
            select: {
              id: true,
              userId: true,
              currentBalance: true,
              status: true,
              accountNumber: true,
            },
          });
          if (!acc) return null;
          return {
            id: acc.id,
            userId: acc.userId,
            currentBalance: acc.currentBalance.toString(),
            status: acc.status as "ACTIVE" | "CLOSED",
            accountNumber: acc.accountNumber,
          };
        },

        updateBalance: async (
          accountId: string,
          newBalance: string,
        ): Promise<void> => {
          await tx.bankAccount.update({
            where: { id: accountId },
            data: { currentBalance: newBalance },
          });
        },

        updateBalances: async (
          balances: { accountId: string; balance: string }[],
        ): Promise<void> => {
          if (balances.length === 0) return;
          // Rows are already locked by lockForUpdate in this transaction, so one
          // statement replaces one round trip per account without changing isolation.
          const values = balances.map(({ accountId, balance }) =>
            Prisma.sql`(${accountId}::text, ${balance}::numeric)`,
          );
          const updated = await this.measureWrite(() => tx.$executeRaw(Prisma.sql`
            UPDATE bank_accounts AS a
            SET current_balance = b.balance, updated_at = CURRENT_TIMESTAMP
            FROM (VALUES ${Prisma.join(values)}) AS b(id, balance)
            WHERE a.id = b.id
          `));
          if (updated !== balances.length) {
            throw new Error(`Expected to update ${balances.length} accounts, updated ${updated}`);
          }
        },
      },

      transactions: {
        findByAccountAndIdempotencyKey: async (
          accountId: string,
          idempotencyKey: string,
        ): Promise<TransactionEntryRecord | null> => {
          const record = await tx.financialTransaction.findUnique({
            where: { uq_cash_idempotency: { accountId, idempotencyKey } },
          });
          return record ? this.toTransactionRecord(record) : null;
        },

        createMany: async (inputs: CreateTransactionEntryInput[]): Promise<void> => {
          if (inputs.length === 0) return;
          // No skipDuplicates: a constraint failure must reject the batch and roll back the money.
          await this.measureWrite(() => tx.financialTransaction.createMany({
            data: inputs.map((input) => ({
              accountId: input.accountId,
              transferId: input.transferId ?? null,
              transactionType: input.transactionType,
              referenceType: input.referenceType,
              amount: input.amount,
              balanceAfter: input.balanceAfter,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey ?? null,
            })),
          }));
        },

        create: async (
          input: CreateTransactionEntryInput,
        ): Promise<TransactionEntryRecord> => {
          const record = await tx.financialTransaction.create({
            data: {
              accountId: input.accountId,
              transferId: input.transferId ?? null,
              transactionType: input.transactionType,
              referenceType: input.referenceType,
              amount: input.amount,
              balanceAfter: input.balanceAfter,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey ?? null,
            },
          });
          return this.toTransactionRecord(record);
        },
      },

      transfers: {
        // Left undefined in batch mode so the use case takes the Step 02 path.
        post: this.compactWrite
          ? (input: PostTransferInput) => this.measureWrite(() => postTransfer(tx, input))
          : undefined,

        findBySourceAndIdempotencyKey: async (
          sourceAccountId: string,
          idempotencyKey: string,
        ): Promise<TransferRecord | null> => {
          const record = await tx.transfer.findUnique({
            where: {
              uq_transfer_idempotency: {
                sourceAccountId,
                idempotencyKey,
              },
            },
          });
          return record ? this.toTransferRecord(record) : null;
        },

        create: async (input: CreateTransferInput): Promise<TransferRecord> => {
          const record = await this.measureWrite(() => tx.transfer.create({
            data: {
              sourceAccountId: input.sourceAccountId,
              destinationAccountId: input.destinationAccountId,
              initiatedByUserId: input.initiatedByUserId,
              amount: input.amount,
              description: input.description ?? null,
              idempotencyKey: input.idempotencyKey,
            },
          }));
          return this.toTransferRecord(record);
        },
      },
    };
  }

  /** Times one transfer write statement, whether it succeeds or fails. */
  private async measureWrite<T>(write: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await write();
    } finally {
      this.telemetry.observe("transfer_write", performance.now() - start);
    }
  }

  private toTransferRecord(record: Transfer): TransferRecord {
    // Same shape as postTransfer returns, so a new transfer and its replay look
    // alike in both write modes: amount is an exact decimal string, not a Decimal.
    return {
      id: record.id,
      sourceAccountId: record.sourceAccountId,
      destinationAccountId: record.destinationAccountId,
      initiatedByUserId: record.initiatedByUserId,
      amount: record.amount.toString(),
      description: record.description,
      idempotencyKey: record.idempotencyKey,
      status: record.status,
      createdAt: record.createdAt,
    };
  }

  private toTransactionRecord(record: FinancialTransaction): TransactionEntryRecord {
    // Explicit mapping keeps the persistence key out of application/API results
    // and preserves integer VND amounts without converting through JS numbers.
    return {
      id: record.id,
      accountId: record.accountId,
      transferId: record.transferId,
      transactionType: record.transactionType,
      referenceType: record.referenceType,
      amount: record.amount.toString(),
      balanceAfter: record.balanceAfter.toString(),
      status: record.status,
      description: record.description,
      createdAt: record.createdAt,
    };
  }
}
