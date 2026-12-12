import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type {
  PostTransferInput,
  TransferRecord,
} from "../../application/ports/unit-of-work.port";

interface PostedTransferRow {
  id: string;
  amount: string;
  description: string | null;
  status: string;
  createdAt: Date;
  entries: number;
}

/**
 * Writes a whole transfer in one SQL statement: both new balances, the transfer
 * row and its DEBIT/CREDIT ledger entries. The batch path needs three
 * statements (updateBalances, transfers.create, createMany) for the same rows,
 * and each extra round trip is time spent holding both account locks.
 *
 * The caller must already hold both account row locks in this transaction and
 * must have checked ownership, status and funds; this function only writes.
 *
 * All parts run in one statement, so a constraint failure in any of them
 * (non-negative balance, foreign key, idempotency key) rejects the statement
 * and the surrounding transaction rolls back every row it touched.
 */
export async function postTransfer(
  tx: Prisma.TransactionClient,
  input: PostTransferInput,
): Promise<TransferRecord> {
  const transferId = randomUUID();
  const debitId = randomUUID();
  const creditId = randomUUID();

  // Amounts and balances stay decimal strings cast to numeric in PostgreSQL;
  // they never pass through a JavaScript number. The transfer is inserted only
  // when both accounts were updated, and the ledger entries copy amount and
  // description from the inserted transfer row so the three rows agree.
  const rows = await tx.$queryRaw<PostedTransferRow[]>(Prisma.sql`
    WITH balances AS (
      UPDATE bank_accounts AS a
      SET current_balance = b.balance, updated_at = CURRENT_TIMESTAMP
      FROM (VALUES
        (${input.sourceAccountId}::text, ${input.sourceBalance}::numeric),
        (${input.destinationAccountId}::text, ${input.destinationBalance}::numeric)
      ) AS b(id, balance)
      WHERE a.id = b.id
      RETURNING a.id
    ),
    posted AS (
      INSERT INTO transfers (
        id, source_account_id, destination_account_id, initiated_by_user_id,
        amount, description, idempotency_key
      )
      SELECT ${transferId}::text, ${input.sourceAccountId}::text, ${input.destinationAccountId}::text,
        ${input.initiatedByUserId}::text, ${input.amount}::numeric,
        ${input.description ?? null}::text, ${input.idempotencyKey}::text
      WHERE (SELECT count(*) FROM balances) = 2
      RETURNING id, amount, description, status, created_at
    ),
    ledger AS (
      INSERT INTO financial_transactions (
        id, account_id, transfer_id, transaction_type, reference_type,
        amount, balance_after, description
      )
      SELECT e.id, e.account_id, p.id, e.transaction_type, e.reference_type,
        p.amount, e.balance_after, p.description
      FROM posted AS p
      CROSS JOIN (VALUES
        (${debitId}::text, ${input.sourceAccountId}::text,
          'DEBIT'::"TransactionType", 'TRANSFER_OUT'::"ReferenceType", ${input.sourceBalance}::numeric),
        (${creditId}::text, ${input.destinationAccountId}::text,
          'CREDIT'::"TransactionType", 'TRANSFER_IN'::"ReferenceType", ${input.destinationBalance}::numeric)
      ) AS e(id, account_id, transaction_type, reference_type, balance_after)
      RETURNING id
    )
    SELECT p.id, p.amount::text AS amount, p.description, p.status::text AS status,
      p.created_at AS "createdAt", (SELECT count(*)::int FROM ledger) AS entries
    FROM posted AS p
  `);

  const posted = rows[0];
  if (!posted || posted.entries !== 2) {
    // An account row was missing. Throwing rolls back the balance that was updated.
    throw new Error("Transfer was not posted: expected two accounts and two ledger entries");
  }

  return {
    id: posted.id,
    sourceAccountId: input.sourceAccountId,
    destinationAccountId: input.destinationAccountId,
    initiatedByUserId: input.initiatedByUserId,
    amount: posted.amount,
    description: posted.description,
    idempotencyKey: input.idempotencyKey,
    status: posted.status,
    createdAt: posted.createdAt,
  };
}
