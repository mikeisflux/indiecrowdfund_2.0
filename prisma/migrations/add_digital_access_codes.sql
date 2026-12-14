-- Migration: digital access codes.
-- A creator-made code that unlocks a campaign's digital files for anyone
-- who redeems it in their IndieCrowdfund library (e.g. Kickstarter backers
-- with no pledge here). Applied automatically by build-and-swap.sh.

CREATE TABLE IF NOT EXISTS "DigitalAccessCode" (
  "id"              TEXT NOT NULL,
  "projectId"       TEXT NOT NULL,
  "name"            TEXT NOT NULL,
  "code"            TEXT NOT NULL,
  "digitalFileIds"  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "isActive"        BOOLEAN NOT NULL DEFAULT true,
  "maxRedemptions"  INTEGER,
  "expiresAt"       TIMESTAMP(3),
  "redemptionCount" INTEGER NOT NULL DEFAULT 0,
  "createdById"     TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitalAccessCode_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitalAccessCode_code_key" ON "DigitalAccessCode"("code");
CREATE INDEX IF NOT EXISTS "DigitalAccessCode_projectId_idx" ON "DigitalAccessCode"("projectId");
DO $$ BEGIN
  ALTER TABLE "DigitalAccessCode" ADD CONSTRAINT "DigitalAccessCode_projectId_fkey"
    FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "DigitalAccessGrant" (
  "id"              TEXT NOT NULL,
  "userId"          TEXT NOT NULL,
  "digitalFileId"   TEXT NOT NULL,
  "accessCodeId"    TEXT NOT NULL,
  "downloadedAt"    TIMESTAMP(3),
  "downloadCount"   INTEGER NOT NULL DEFAULT 0,
  "readingProgress" JSONB,
  "lastReadAt"      TIMESTAMP(3),
  "readingStatus"   "ReadingStatus" NOT NULL DEFAULT 'UNREAD',
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DigitalAccessGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DigitalAccessGrant_userId_digitalFileId_key" ON "DigitalAccessGrant"("userId", "digitalFileId");
CREATE INDEX IF NOT EXISTS "DigitalAccessGrant_userId_idx" ON "DigitalAccessGrant"("userId");
CREATE INDEX IF NOT EXISTS "DigitalAccessGrant_accessCodeId_idx" ON "DigitalAccessGrant"("accessCodeId");
CREATE INDEX IF NOT EXISTS "DigitalAccessGrant_digitalFileId_idx" ON "DigitalAccessGrant"("digitalFileId");
DO $$ BEGIN
  ALTER TABLE "DigitalAccessGrant" ADD CONSTRAINT "DigitalAccessGrant_accessCodeId_fkey"
    FOREIGN KEY ("accessCodeId") REFERENCES "DigitalAccessCode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
DO $$ BEGIN
  ALTER TABLE "DigitalAccessGrant" ADD CONSTRAINT "DigitalAccessGrant_digitalFileId_fkey"
    FOREIGN KEY ("digitalFileId") REFERENCES "DigitalFile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
