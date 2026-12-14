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

const log = logger.child({ module: "indiekit-kickstarter-backers" });

export const dynamic = "force-dynamic";

// Kickstarter backer report for a campaign (IndieKit → Digital Delivery).
//   GET    ?projectId=&q=      summary (+ up to 50 matching backers when q is set)
//   POST   multipart { projectId, file }   import/refresh the report (upsert by backer number)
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

    const base = await summary(projectId);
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
    return NextResponse.json({
      success: true,
      created,
      updated,
      skipped: report.skipped,
      ...(await summary(projectId)),
    });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backers import failed");
    return NextResponse.json({ error: "Import failed. Check the file and try again." }, { status: 500 });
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
    return NextResponse.json({ success: true, removed: res.count, kept, ...(await summary(projectId)) });
  } catch (err) {
    log.error({ err: formatError(err) }, "kickstarter backers clear failed");
    return NextResponse.json({ error: "Could not clear the list" }, { status: 500 });
  }
}
