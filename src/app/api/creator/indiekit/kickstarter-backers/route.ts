import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import {
  parseKickstarterBackerReport,
  normalizeItemKey,
  type BackerItem,
} from "@/lib/fulfillment/kickstarter-backer-report";

import { z } from "zod";
import { loadPullInState, syncPullInCode } from "@/lib/fulfillment/backer-pull-in";

const log = logger.child({ module: "indiekit-kickstarter-backers" });

export const dynamic = "force-dynamic";

// Kickstarter Digital Backer Pull In (IndieKit → Digital Delivery).
//   GET    ?projectId=&q=      summary + pull-in state (files, matching, code),
//                              and up to 50 matching backers when q is set
//   POST   multipart { projectId, file }   import/refresh the report (upsert by
//                              backer number), then create or update the
//                              campaign's access code from it automatically
//   PUT    { projectId, rules?, customCode? }  save the creator's edits to the
//                              matching and/or the code text
//   PATCH  { projectId, backerId, action: "release" }  free a backer number that
//                              was redeemed by the wrong account
//   DELETE ?projectId=         remove every backer nobody has claimed yet

const SOURCE = "KICKSTARTER";
const MAX_FILE_SIZE = 20 * 1024 * 1024;

async function authorizedProject(userId: string, projectId: string) {
  return db.project.findFirst({
    where: {
      id: projectId,
      deletedAt: null,
      OR: [{ creatorId: userId }, { collaborators: { some: { userId, status: "ACCEPTED" } } }],
    },
    select: { id: true, title: true },
  });
}

type ItemRow = { sku: string; label: string; backers: number };

async function summary(projectId: string) {
  const rows = await db.externalBackerRecord.findMany({
    where: { projectId, source: SOURCE },
    select: { items: true, claimedByUserId: true, importedAt: true, updatedAt: true },
  });
  const items = new Map<string, ItemRow>();
  let claimed = 0;
  let lastImportedAt: Date | null = null;
  for (const r of rows) {
    if (r.claimedByUserId) claimed++;
    if (!lastImportedAt || r.updatedAt > lastImportedAt) lastImportedAt = r.updatedAt;
    const list = Array.isArray(r.items) ? (r.items as unknown as BackerItem[]) : [];
    for (const it of list) {
      const key = normalizeItemKey(it.sku);
      const prev = items.get(key);
      if (prev) prev.backers++;
      else items.set(key, { sku: it.sku, label: it.label, backers: 1 });
    }
  }
  return {
    total: rows.length,
    claimed,
    lastImportedAt: lastImportedAt?.toISOString() ?? null,
    items: [...items.values()].sort((a, b) => b.backers - a.backers || a.label.localeCompare(b.label)),
  };
}

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const url = new URL(req.url);
    const projectId = url.searchParams.get("projectId") || "";
    const q = (url.searchParams.get("q") || "").trim();
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const base = { ...(await summary(projectId)), pullIn: await loadPullInState(projectId) };
    if (!q) return NextResponse.json(base);

    const digits = q.replace(/\D/g, "");
    const matches = await db.externalBackerRecord.findMany({
      where: {
        projectId,
        source: SOURCE,
        OR: [
          ...(digits ? [{ backerNumber: digits }, { backerUid: digits }] : []),
          { email: { contains: q.toLowerCase() } },
          { name: { contains: q, mode: "insensitive" as const } },
        ],
      },
      orderBy: { backerNumber: "asc" },
      take: 50,
    });
    const userIds = [...new Set(matches.map((m: { claimedByUserId: string | null }) => m.claimedByUserId).filter(Boolean))] as string[];
    const users = userIds.length
      ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true, name: true } })
      : [];
    const userMap = new Map(users.map((u: { id: string; email: string; name: string | null }) => [u.id, u]));
    return NextResponse.json({
      ...base,
      backers: matches.map((m: {
        id: string; backerNumber: string; backerUid: string | null; name: string | null; email: string | null;
        rewardTitle: string | null; pledgeAmount: unknown; pledgedStatus: string | null; items: unknown;
        claimedByUserId: string | null; claimedAt: Date | null;
      }) => ({
        id: m.id,
        backerNumber: m.backerNumber,
        backerUid: m.backerUid,
        name: m.name,
        email: m.email,
        rewardTitle: m.rewardTitle,
        pledgeAmount: m.pledgeAmount == null ? null : Number(m.pledgeAmount),
        pledgedStatus: m.pledgedStatus,
        items: Array.isArray(m.items) ? m.items : [],
        claimedBy: m.claimedByUserId ? userMap.get(m.claimedByUserId) ?? { id: m.claimedByUserId, email: null, name: null } : null,
        claimedAt: m.claimedAt?.toISOString() ?? null,
      })),
    });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backers GET failed");
    return NextResponse.json({ error: "Failed to load the backer report" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const form = await req.formData();
    const projectId = String(form.get("projectId") || "");
    const file = form.get("file");
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });
    if (!(file instanceof File)) return NextResponse.json({ error: "Attach the Kickstarter backer report CSV" }, { status: 400 });
    if (file.size > MAX_FILE_SIZE) return NextResponse.json({ error: "The CSV must be 20 MB or smaller" }, { status: 400 });

    let report;
    try {
      report = parseKickstarterBackerReport(await file.text());
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not read that CSV" }, { status: 400 });
    }
    if (report.backers.length === 0) {
      return NextResponse.json({ error: "No backers with a backer number were found in that file" }, { status: 400 });
    }

    const existing = await db.externalBackerRecord.findMany({
      where: { projectId, source: SOURCE },
      select: { id: true, backerNumber: true },
    });
    const byNumber = new Map(existing.map((e: { id: string; backerNumber: string }) => [e.backerNumber, e.id]));

    let created = 0;
    let updated = 0;
    // Chunked so a 5,000-row report doesn't hold one transaction open for long.
    const CHUNK = 200;
    for (let i = 0; i < report.backers.length; i += CHUNK) {
      const slice = report.backers.slice(i, i + CHUNK);
      await db.$transaction(
        slice.map((b) => {
          const data = {
            backerUid: b.backerUid,
            name: b.name,
            email: b.email,
            rewardTitle: b.rewardTitle,
            pledgeAmount: b.pledgeAmount,
            pledgedStatus: b.pledgedStatus,
            items: b.items as unknown as object[],
          };
          const id = byNumber.get(b.backerNumber);
          if (id) {
            updated++;
            // Claims are never touched by a re-import.
            return db.externalBackerRecord.update({ where: { id }, data });
          }
          created++;
          return db.externalBackerRecord.create({ data: { projectId, source: SOURCE, backerNumber: b.backerNumber, ...data } });
        })
      );
    }

    log.info({ projectId, created, updated, skipped: report.skipped, actorId: session.user.id }, "Kickstarter backer report imported");

    // The automation: match the imported items to the uploaded files and
    // create (or refresh) the one code backers will redeem. Existing edits
    // to the matching are kept; only files with no rule yet are filled in.
    const synced = await syncPullInCode({ projectId, actorId: session.user.id });
    return NextResponse.json({
      success: true,
      created,
      updated,
      skipped: report.skipped,
      codeCreated: "created" in synced ? synced.created : false,
      codeError: "error" in synced ? synced.error : null,
      ...(await summary(projectId)),
      pullIn: await loadPullInState(projectId),
    });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backers import failed");
    return NextResponse.json({ error: "Import failed. Check the file and try again." }, { status: 500 });
  }
}

const putSchema = z.object({
  projectId: z.string().min(1),
  rules: z
    .array(z.object({ fileId: z.string().min(1), items: z.array(z.string().trim().min(1).max(160)).max(80) }))
    .max(200)
    .optional(),
  customCode: z.string().trim().max(40).optional(),
});

export async function PUT(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const parsed = putSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 });
    }
    const { projectId, rules, customCode } = parsed.data;
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const synced = await syncPullInCode({ projectId, actorId: session.user.id, rules, customCode });
    if ("error" in synced) return NextResponse.json({ error: synced.error }, { status: 400 });
    return NextResponse.json({ success: true, ...(await summary(projectId)), pullIn: await loadPullInState(projectId) });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter pull-in save failed");
    return NextResponse.json({ error: "Could not save the matching. Try again." }, { status: 500 });
  }
}

const patchSchema = z.object({
  projectId: z.string().min(1),
  backerId: z.string().min(1),
  action: z.literal("release"),
});

// Free a backer number so the right account can redeem with it. The account
// that held it loses the files it unlocked through this campaign's
// backer-number codes; nothing it got any other way is touched.
export async function PATCH(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const parsed = patchSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
    const { projectId, backerId } = parsed.data;
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const backer = await db.externalBackerRecord.findFirst({
      where: { id: backerId, projectId, source: SOURCE },
      select: { id: true, backerNumber: true, claimedByUserId: true },
    });
    if (!backer) return NextResponse.json({ error: "Backer not found" }, { status: 404 });
    if (!backer.claimedByUserId) return NextResponse.json({ error: "That backer number has not been redeemed." }, { status: 400 });

    const previousUserId = backer.claimedByUserId;
    // Another number this account still holds on the campaign keeps its files.
    const otherClaims = await db.externalBackerRecord.count({
      where: { projectId, source: SOURCE, claimedByUserId: previousUserId, id: { not: backer.id } },
    });
    let revoked = 0;
    await db.$transaction(async (tx) => {
      await tx.externalBackerRecord.update({ where: { id: backer.id }, data: { claimedByUserId: null, claimedAt: null } });
      if (otherClaims === 0) {
        const res = await tx.digitalAccessGrant.deleteMany({
          where: { userId: previousUserId, accessCode: { projectId, requireBackerNumber: true } },
        });
        revoked = res.count;
      }
    });
    log.info({ projectId, backerId, previousUserId, revoked, actorId: session.user.id }, "Kickstarter backer number released");
    return NextResponse.json({ success: true, revoked, ...(await summary(projectId)), pullIn: await loadPullInState(projectId) });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backer release failed");
    return NextResponse.json({ error: "Could not release that backer number. Try again." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const projectId = new URL(req.url).searchParams.get("projectId") || "";
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const res = await db.externalBackerRecord.deleteMany({ where: { projectId, source: SOURCE, claimedByUserId: null } });
    const kept = await db.externalBackerRecord.count({ where: { projectId, source: SOURCE } });
    log.info({ projectId, removed: res.count, kept, actorId: session.user.id }, "Kickstarter backer report cleared");
    return NextResponse.json({ success: true, removed: res.count, kept, ...(await summary(projectId)), pullIn: await loadPullInState(projectId) });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backers clear failed");
    return NextResponse.json({ error: "Could not clear the list" }, { status: 500 });
  }
}
