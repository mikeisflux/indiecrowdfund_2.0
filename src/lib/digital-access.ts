import { randomBytes } from "crypto";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import {
  backerQualifies,
  filesForBacker,
  normalizeBackerNumber,
  readFileRules,
  type BackerItem,
  pledgeUnpaid,
} from "@/lib/fulfillment/kickstarter-backer-report";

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

export type RedeemFailure =
  | "NOT_FOUND"
  | "INACTIVE"
  | "EXPIRED"
  | "EXHAUSTED"
  | "NO_FILES"
  | "BACKER_NUMBER_REQUIRED"
  | "BACKER_NOT_FOUND"
  | "BACKER_CLAIMED"
  | "BACKER_NOT_ELIGIBLE";

export type RedeemOutcome =
  | { ok: true; projectTitle: string; files: { id: string; name: string }[]; alreadyHad: number }
  | { ok: false; code: RedeemFailure; error: string };

/**
 * Redeem a code for a user. Idempotent for the same user: redeeming twice
 * grants nothing new and does not count a second redemption.
 *
 * Codes with `requireBackerNumber` also need `backerNumber`: the Kickstarter
 * backer number (or backer UID) from the creator's imported backer report.
 * The first account to redeem with a number owns it; the backer's pledge
 * must include one of the code's qualifying items when any are set.
 */
export async function redeemAccessCode(userId: string, rawCode: string, backerNumber?: string): Promise<RedeemOutcome> {
  const code = normalizeAccessCode(rawCode);
  if (code.length < 4) return { ok: false, code: "NOT_FOUND", error: "That code doesn't look right. Check it and try again." };

  const row = await db.digitalAccessCode.findUnique({
    where: { code },
    include: { project: { select: { id: true, title: true } } },
  });
  if (!row) return { ok: false, code: "NOT_FOUND", error: "We couldn't find that code. Check the spelling, or ask the creator for a fresh one." };
  if (!row.isActive) return { ok: false, code: "INACTIVE", error: "This code has been turned off by the creator." };
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return { ok: false, code: "EXPIRED", error: "This code has expired." };

  let backerRecordId: string | null = null;
  // null = every file on the code; an array = only these (per-backer rules).
  let entitledFileIds: string[] | null = null;
  if (row.requireBackerNumber) {
    const num = normalizeBackerNumber(backerNumber ?? "");
    if (!num) {
      return { ok: false, code: "BACKER_NUMBER_REQUIRED", error: "This code also needs your Kickstarter backer number. Type it in the Backer # box." };
    }
    const backer = await db.externalBackerRecord.findFirst({
      where: { projectId: row.projectId, OR: [{ backerNumber: num }, { backerUid: num }] },
      orderBy: { backerNumber: "asc" },
    });
    if (!backer) {
      return {
        ok: false,
        code: "BACKER_NOT_FOUND",
        error: `We couldn't find backer #${num} on this campaign's Kickstarter list. Check the number on your Kickstarter pledge, or contact the creator with the email you used on Kickstarter.`,
      };
    }
    if (backer.claimedByUserId && backer.claimedByUserId !== userId) {
      return {
        ok: false,
        code: "BACKER_CLAIMED",
        error: `Backer #${backer.backerNumber} has already been used by another IndieCrowdfund account. If that wasn't you, contact the creator.`,
      };
    }
    // Backer numbers are small and sequential, so the code is the only real
    // secret. One number per account per campaign keeps someone who has the
    // code from trying other people's numbers to collect a better pledge.
    const alreadyHolds = await db.externalBackerRecord.findFirst({
      where: { projectId: row.projectId, claimedByUserId: userId, id: { not: backer.id } },
      select: { backerNumber: true },
    });
    if (alreadyHolds) {
      return {
        ok: false,
        code: "BACKER_CLAIMED",
        error: `This account already redeemed with backer #${alreadyHolds.backerNumber} on this campaign, and each account can use one backer number. If you backed twice on Kickstarter, contact the creator.`,
      };
    }
    if (pledgeUnpaid(backer.pledgedStatus)) {
      return {
        ok: false,
        code: "BACKER_NOT_ELIGIBLE",
        error: `Kickstarter shows the pledge for backer #${backer.backerNumber} as "${backer.pledgedStatus}", so it wasn't collected. If you have since paid, contact the creator.`,
      };
    }
    const items = Array.isArray(backer.items) ? (backer.items as unknown as BackerItem[]) : [];
    if (!backerQualifies({ rewardTitle: backer.rewardTitle, items }, row.qualifyingItems)) {
      return {
        ok: false,
        code: "BACKER_NOT_ELIGIBLE",
        error: `Your Kickstarter pledge (backer #${backer.backerNumber}) didn't include this item. Check which code goes with the reward you backed.`,
      };
    }
    backerRecordId = backer.id;
    // One code, different files per backer: keep only the files this
    // backer's pledge covers.
    const rules = readFileRules(row.fileRules);
    if (rules.length > 0) {
      entitledFileIds = filesForBacker(row.digitalFileIds, rules, { rewardTitle: backer.rewardTitle, items });
      if (entitledFileIds.length === 0) {
        return {
          ok: false,
          code: "BACKER_NOT_ELIGIBLE",
          error: `We found backer #${backer.backerNumber}, but that Kickstarter pledge doesn't include any of the digital items this code unlocks. If you think that's wrong, contact the creator with the email you used on Kickstarter.`,
        };
      }
    }
  }

  const files = await db.digitalFile.findMany({
    where: { id: { in: entitledFileIds ?? row.digitalFileIds }, projectId: row.projectId, uploadStatus: "READY", replacesFileId: null },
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
    await claimBackerRecord(backerRecordId, userId);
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
    if (backerRecordId) {
      // updateMany with the null guard keeps a racing second account from
      // overwriting the first claim.
      await tx.externalBackerRecord.updateMany({
        where: { id: backerRecordId, claimedByUserId: null },
        data: { claimedByUserId: userId, claimedAt: new Date() },
      });
    }
  });

  log.info({ userId, codeId: row.id, projectId: row.projectId, files: missing.length, backerRecordId }, "Access code redeemed");
  return { ok: true, projectTitle: row.project.title, files, alreadyHad: have.size };
}

async function claimBackerRecord(backerRecordId: string | null, userId: string): Promise<void> {
  if (!backerRecordId) return;
  await db.externalBackerRecord.updateMany({
    where: { id: backerRecordId, claimedByUserId: null },
    data: { claimedByUserId: userId, claimedAt: new Date() },
  });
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
