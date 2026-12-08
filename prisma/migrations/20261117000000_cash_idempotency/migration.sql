-- Keep the column nullable for existing rows, unkeyed cash requests and transfer
-- ledger entries. No backfill is needed; PostgreSQL allows multiple NULL keys.
BEGIN;

ALTER TABLE "financial_transactions"
    ADD COLUMN "idempotency_key" VARCHAR(128);

-- One key per account across both deposits and withdrawals. The same key can
-- still be used for a different account.
CREATE UNIQUE INDEX "financial_transactions_account_id_idempotency_key_key"
    ON "financial_transactions"("account_id", "idempotency_key");

COMMIT;
