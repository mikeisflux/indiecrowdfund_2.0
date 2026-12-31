-- Migration: per-file rules on an access code, and the automated
-- Kickstarter pull-in code. Applied automatically by build-and-swap.sh.
--
-- fileRules lets one code give each backer only the files their pledge
-- covers ([{ "fileId": "...", "items": ["DS3-D", ...] }]). kind marks the
-- single code per campaign that the Kickstarter Digital Backer Pull In
-- creates and maintains from the imported backer report.

ALTER TABLE "DigitalAccessCode" ADD COLUMN IF NOT EXISTS "fileRules" JSONB;
ALTER TABLE "DigitalAccessCode" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'MANUAL';
CREATE INDEX IF NOT EXISTS "DigitalAccessCode_projectId_kind_idx" ON "DigitalAccessCode"("projectId", "kind");
