-- Migration: imported backer reports + backer-number verification on access codes.
-- Applied automatically by build-and-swap.sh.

ALTER TABLE "DigitalAccessCode" ADD COLUMN IF NOT EXISTS "requireBackerNumber" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DigitalAccessCode" ADD COLUMN IF NOT EXISTS "qualifyingItems" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE IF NOT EXISTS "ExternalBackerRecord" (
  "id"              TEXT NOT NULL,
  "projectId"       TEXT NOT NULL,
  "source"          TEXT NOT NULL DEFAULT 'KICKSTARTER',
  "backerNumber"    TEXT NOT NULL,
  "backerUid"       TEXT,
  "name"            TEXT,
  "email"           TEXT,
  "rewardTitle"     TEXT,
  "pledgeAmount"    DECIMAL(10,2),
  "pledgedStatus"   TEXT,
  "items"           JSONB NOT NULL DEFAULT '[]',
  "claimedByUserId" TEXT,
  "claimedAt"       TIMESTAMP(3),
  "importedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ExternalBackerRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "ExternalBackerRecord_projectId_source_backerNumber_key" ON "ExternalBackerRecord"("projectId", "source", "backerNumber");
CREATE INDEX IF NOT EXISTS "ExternalBackerRecord_projectId_email_idx" ON "ExternalBackerRecord"("projectId", "email");
CREATE INDEX IF NOT EXISTS "ExternalBackerRecord_projectId_backerUid_idx" ON "ExternalBackerRecord"("projectId", "backerUid");
CREATE INDEX IF NOT EXISTS "ExternalBackerRecord_claimedByUserId_idx" ON "ExternalBackerRecord"("claimedByUserId");
DO $$ BEGIN
  ALTER TABLE "ExternalBackerRecord" ADD CONSTRAINT "ExternalBackerRecord_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
