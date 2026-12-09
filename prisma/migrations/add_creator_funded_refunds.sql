-- Migration: creator-funded refunds after a campaign closes.
-- The refund amount is charged to the creator's chargeback protection card
-- first; the backer is refunded through the pledge's processor second.
-- Applied automatically by build-and-swap.sh (auth via ~/.pgpass).

DO $$ BEGIN
  CREATE TYPE "CreatorFundedRefundStatus" AS ENUM (
    'AWAITING_CARD', 'CHARGED', 'COMPLETED', 'CHARGE_REVERSED', 'NEEDS_REVIEW', 'CANCELLED'
  );
EXCEPTION WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "CreatorFundedRefund" (
  "id"                    TEXT NOT NULL,
  "pledgeId"              TEXT NOT NULL,
  "projectId"             TEXT NOT NULL,
  "creatorId"             TEXT NOT NULL,
  "requestedById"         TEXT NOT NULL,
  "refundRequestId"       TEXT,
  "amount"                DECIMAL(10,2) NOT NULL,
  "isPartial"             BOOLEAN NOT NULL DEFAULT false,
  "reason"                TEXT NOT NULL,
  "notifyBacker"          BOOLEAN NOT NULL DEFAULT true,
  "processor"             TEXT NOT NULL,
  "status"                "CreatorFundedRefundStatus" NOT NULL DEFAULT 'AWAITING_CARD',
  "chargeIdempotencyKey"  TEXT NOT NULL,
  "chargeAttempts"        INTEGER NOT NULL DEFAULT 0,
  "divinityCoinPaymentId" TEXT,
  "chargedAt"             TIMESTAMP(3),
  "chargeError"           TEXT,
  "cardLastFour"          TEXT,
  "cardBrand"             TEXT,
  "refundReference"       TEXT,
  "refundedAt"            TIMESTAMP(3),
  "refundError"           TEXT,
  "reversalRefundId"      TEXT,
  "reversedAt"            TIMESTAMP(3),
  "balanceCredit"         DECIMAL(10,2) NOT NULL DEFAULT 0,
  "feesRetained"          DECIMAL(10,2) NOT NULL DEFAULT 0,
  "lockedAt"              TIMESTAMP(3),
  "completedAt"           TIMESTAMP(3),
  "createdAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CreatorFundedRefund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CreatorFundedRefund_chargeIdempotencyKey_key" ON "CreatorFundedRefund"("chargeIdempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "CreatorFundedRefund_divinityCoinPaymentId_key" ON "CreatorFundedRefund"("divinityCoinPaymentId");
CREATE INDEX IF NOT EXISTS "CreatorFundedRefund_pledgeId_idx" ON "CreatorFundedRefund"("pledgeId");
CREATE INDEX IF NOT EXISTS "CreatorFundedRefund_projectId_status_idx" ON "CreatorFundedRefund"("projectId", "status");
CREATE INDEX IF NOT EXISTS "CreatorFundedRefund_creatorId_status_idx" ON "CreatorFundedRefund"("creatorId", "status");
