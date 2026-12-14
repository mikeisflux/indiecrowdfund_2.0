import { randomBytes } from "crypto";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";

const log = logger.child({ module: "digital-access" });

// Digital access codes.
//
// A creator makes a code on the Digital Delivery tab, picks which of the
// campaign's uploaded files it unlocks, and hands it to people who have no
// pledge on IndieCrowdfund — Kickstarter backers, for instance. They create
// an account, open their Digital Library, type the code, and the files
// appear. Each (user, file) pair gets a DigitalAccessGrant, which the
// backer routes treat exactly like an explicit distribution.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

/** Upper-case, keep letters and digits and hyphens, so "puppet 2" and "PUPPET-2" compare equal. */
export function normalizeAccessCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9-]/g, "");
}

/** e.g. PUPPET-7K3M-Q9X2 — a readable prefix plus 8 random characters. */
export function generateAccessCode(prefix: string): string {
  const clean = normalizeAccessCode(prefix).replace(/-/g, "").slice(0, 10) || "ICF";
  const bytes = randomBytes(8);
  let tail = "";
  for (let i = 0; i < 8; i++) tail += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${clean}-${tail.slice(0, 4)}-${tail.slice(4)}`;
}

export type RedeemOutcome =
  | { ok: true; projectTitle: string; files: { id: string; name: string }[]; alreadyHad: number }
  | { ok: false; code: "NOT_FOUND" | "INACTIVE" | "EXPIRED" | "EXHAUSTED" | "NO_FILES"; error: string };

/**
 * Redeem a code for a user. Idempotent for the same user: redeeming twice
 * grants nothing new and does not count a second redemption.
 */
export async function redeemAccessCode(userId: string, rawCode: string): Promise<RedeemOutcome> {
  const code = normalizeAccessCode(rawCode);
  if (code.length < 4) return { ok: false, code: "NOT_FOUND", error: "That code doesn't look right. Check it and try again." };

  const row = await db.digitalAccessCode.findUnique({
    where: { code },
    include: { project: { select: { id: true, title: true } } },
  });
  if (!row) return { ok: false, code: "NOT_FOUND", error: "We couldn't find that code. Check the spelling, or ask the creator for a fresh one." };
  if (!row.isActive) return { ok: false, code: "INACTIVE", error: "This code has been turned off by the creator." };
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return { ok: false, code: "EXPIRED", error: "This code has expired." };

  const files = await db.digitalFile.findMany({
    where: { id: { in: row.digitalFileIds }, projectId: row.projectId, uploadStatus: "READY", replacesFileId: null },
    select: { id: true, name: true },
  });
  if (files.length === 0) return { ok: false, code: "NO_FILES", error: "This code has no files attached yet. Ask the creator to check it." };

  const existing = await db.digitalAccessGrant.findMany({
    where: { userId, digitalFileId: { in: files.map((f: { id: string }) => f.id) } },
    select: { digitalFileId: true },
  });
  const have = new Set(existing.map((e: { digitalFileId: string }) => e.digitalFileId));
  const missing = files.filter((f: { id: string }) => !have.has(f.id));

  // Someone who already redeemed this code is just reopening the page.
  if (missing.length === 0) {
    return { ok: true, projectTitle: row.project.title, files, alreadyHad: files.length };
  }

  const firstTimeForThisCode = !(await db.digitalAccessGrant.findFirst({ where: { userId, accessCodeId: row.id }, select: { id: true } }));
  if (firstTimeForThisCode && row.maxRedemptions != null && row.redemptionCount >= row.maxRedemptions) {
    return { ok: false, code: "EXHAUSTED", error: "This code has reached its redemption limit." };
  }

  await db.$transaction(async (tx) => {
    for (const f of missing) {
      // createMany would also do, but skipDuplicates keeps a parallel double
      // submit from throwing on the unique index.
      await tx.digitalAccessGrant.createMany({
        data: [{ userId, digitalFileId: f.id, accessCodeId: row.id }],
        skipDuplicates: true,
      });
    }
    if (firstTimeForThisCode) {
      await tx.digitalAccessCode.update({ where: { id: row.id }, data: { redemptionCount: { increment: 1 } } });
    }
  });

  log.info({ userId, codeId: row.id, projectId: row.projectId, files: missing.length }, "Access code redeemed");
  return { ok: true, projectTitle: row.project.title, files, alreadyHad: have.size };
}

/** Ids of every file a user holds through a code. */
export async function grantedFileIds(userId: string): Promise<Set<string>> {
  const rows = await db.digitalAccessGrant.findMany({ where: { userId }, select: { digitalFileId: true } });
  return new Set(rows.map((r: { digitalFileId: string }) => r.digitalFileId));
}

/** The user's grant for one file, if any. */
export async function grantForFile(userId: string, digitalFileId: string) {
  return db.digitalAccessGrant.findUnique({ where: { userId_digitalFileId: { userId, digitalFileId } } });
}

/** Record a download against a grant (mirrors the DigitalDistribution upsert for pledges). */
export async function recordGrantDownload(grantId: string): Promise<void> {
  await db.digitalAccessGrant.update({
    where: { id: grantId },
    data: { downloadedAt: new Date(), downloadCount: { increment: 1 } },
  });
}
