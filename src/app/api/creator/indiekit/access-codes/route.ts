import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { generateAccessCode, normalizeAccessCode } from "@/lib/digital-access";
import { readFileRules } from "@/lib/fulfillment/kickstarter-backer-report";

const log = logger.child({ module: "indiekit-access-codes" });

export const dynamic = "force-dynamic";

// Digital access codes for a campaign (IndieKit → Digital Delivery).
//   GET    ?projectId=           list codes with redemption counts
//   POST   { projectId, name, code?, digitalFileIds, maxRedemptions?, expiresAt? }
//   PATCH  { projectId, codeId, isActive?, name?, digitalFileIds?, maxRedemptions?, expiresAt? }
//   DELETE ?projectId=&codeId=   (refused once anyone has redeemed it; deactivate instead)

async function authorizedProject(userId: string, projectId: string) {
  return db.project.findFirst({
    where: {
      id: projectId,
      deletedAt: null,
      OR: [{ creatorId: userId }, { collaborators: { some: { userId, status: "ACCEPTED" } } }],
    },
    select: { id: true, title: true, slug: true },
  });
}

function serialize(c: {
  id: string;
  name: string;
  code: string;
  digitalFileIds: string[];
  isActive: boolean;
  maxRedemptions: number | null;
  expiresAt: Date | null;
  redemptionCount: number;
  requireBackerNumber: boolean;
  qualifyingItems: string[];
  fileRules?: unknown;
  kind?: string;
  createdAt: Date;
}, fileNames: Map<string, string>) {
  return {
    id: c.id,
    name: c.name,
    code: c.code,
    digitalFileIds: c.digitalFileIds,
    files: c.digitalFileIds.map((id) => ({ id, name: fileNames.get(id) ?? "(deleted file)" })),
    isActive: c.isActive,
    maxRedemptions: c.maxRedemptions,
    expiresAt: c.expiresAt?.toISOString() ?? null,
    redemptionCount: c.redemptionCount,
    requireBackerNumber: c.requireBackerNumber,
    qualifyingItems: c.qualifyingItems,
    fileRules: readFileRules(c.fileRules),
    kind: c.kind ?? "MANUAL",
    createdAt: c.createdAt.toISOString(),
  };
}

/** Keep rules for files the code unlocks, de-duplicated, empty rules dropped. */
function cleanFileRules(
  rules: { fileId: string; items: string[] }[] | undefined,
  fileIds: string[] | undefined
): { fileId: string; items: string[] }[] | undefined {
  if (!rules) return undefined;
  const allowed = fileIds ? new Set(fileIds) : null;
  const seen = new Set<string>();
  const out: { fileId: string; items: string[] }[] = [];
  for (const r of rules) {
    if (seen.has(r.fileId) || (allowed && !allowed.has(r.fileId))) continue;
    seen.add(r.fileId);
    const items = [...new Set(r.items.map((i) => i.trim()).filter(Boolean))];
    if (items.length > 0) out.push({ fileId: r.fileId, items });
  }
  return out;
}

async function fileNameMap(projectId: string): Promise<Map<string, string>> {
  const files = await db.digitalFile.findMany({ where: { projectId }, select: { id: true, name: true } });
  return new Map(files.map((f: { id: string; name: string }) => [f.id, f.name]));
}

export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const projectId = new URL(req.url).searchParams.get("projectId") || "";
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const [codes, names] = await Promise.all([
      db.digitalAccessCode.findMany({ where: { projectId }, orderBy: { createdAt: "desc" } }),
      fileNameMap(projectId),
    ]);
    return NextResponse.json({ codes: codes.map((c: Parameters<typeof serialize>[0]) => serialize(c, names)) });
  } catch (err) {
    log.error({ err: formatError(err) }, "list access codes failed");
    return NextResponse.json({ error: "Failed to load access codes" }, { status: 500 });
  }
}

const createSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().trim().min(2).max(80),
  code: z.string().trim().max(40).optional(),
  digitalFileIds: z.array(z.string().min(1)).min(1).max(50),
  maxRedemptions: z.number().int().min(1).max(1_000_000).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  requireBackerNumber: z.boolean().optional(),
  qualifyingItems: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  fileRules: z
    .array(z.object({ fileId: z.string().min(1), items: z.array(z.string().trim().min(1).max(120)).max(50) }))
    .max(50)
    .optional(),
});

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const parsed = createSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 });
    }
    const { projectId, name, digitalFileIds, maxRedemptions, expiresAt, requireBackerNumber, qualifyingItems, fileRules } = parsed.data;
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    if (requireBackerNumber && (await db.externalBackerRecord.count({ where: { projectId } })) === 0) {
      return NextResponse.json({ error: "Import your Kickstarter backer report first — there is nothing to check backer numbers against yet." }, { status: 400 });
    }

    // Only this campaign's uploaded, finished files can be attached.
    const files = await db.digitalFile.findMany({
      where: { id: { in: digitalFileIds }, projectId, uploadStatus: "READY", replacesFileId: null },
      select: { id: true },
    });
    if (files.length !== new Set(digitalFileIds).size) {
      return NextResponse.json({ error: "One of the selected files is not an uploaded file on this campaign" }, { status: 400 });
    }

    let code = parsed.data.code ? normalizeAccessCode(parsed.data.code) : "";
    if (parsed.data.code && code.length < 6) {
      return NextResponse.json({ error: "A custom code needs at least 6 letters or numbers" }, { status: 400 });
    }
    if (!code) code = generateAccessCode(project.slug.split("-").slice(0, 2).join(""));
    if (await db.digitalAccessCode.findUnique({ where: { code }, select: { id: true } })) {
      return NextResponse.json({ error: "That code is already in use. Pick another." }, { status: 409 });
    }

    const row = await db.digitalAccessCode.create({
      data: {
        projectId,
        name,
        code,
        digitalFileIds: [...new Set(digitalFileIds)],
        maxRedemptions: maxRedemptions ?? null,
        expiresAt: expiresAt ? new Date(expiresAt) : null,
        requireBackerNumber: requireBackerNumber ?? false,
        qualifyingItems: requireBackerNumber ? [...new Set(qualifyingItems ?? [])] : [],
        // Rules only mean something with a backer number, and only for
        // files the code actually unlocks.
        fileRules: requireBackerNumber
          ? cleanFileRules(fileRules, digitalFileIds)
          : undefined,
        createdById: session.user.id,
      },
    });
    log.info({ projectId, codeId: row.id, files: digitalFileIds.length, actorId: session.user.id }, "Access code created");
    return NextResponse.json({ code: serialize(row, await fileNameMap(projectId)) });
  } catch (err) {
    log.error({ err: formatError(err) }, "create access code failed");
    return NextResponse.json({ error: "Failed to create access code" }, { status: 500 });
  }
}

const patchSchema = z.object({
  projectId: z.string().min(1),
  codeId: z.string().min(1),
  name: z.string().trim().min(2).max(80).optional(),
  isActive: z.boolean().optional(),
  digitalFileIds: z.array(z.string().min(1)).min(1).max(50).optional(),
  maxRedemptions: z.number().int().min(1).max(1_000_000).nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  requireBackerNumber: z.boolean().optional(),
  qualifyingItems: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  fileRules: z
    .array(z.object({ fileId: z.string().min(1), items: z.array(z.string().trim().min(1).max(120)).max(50) }))
    .max(50)
    .optional(),
});

export async function PATCH(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const parsed = patchSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 });
    }
    const { projectId, codeId, ...changes } = parsed.data;
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    if (changes.digitalFileIds) {
      const files = await db.digitalFile.findMany({
        where: { id: { in: changes.digitalFileIds }, projectId, uploadStatus: "READY", replacesFileId: null },
        select: { id: true },
      });
      if (files.length !== new Set(changes.digitalFileIds).size) {
        return NextResponse.json({ error: "One of the selected files is not an uploaded file on this campaign" }, { status: 400 });
      }
    }

    const updated = await db.digitalAccessCode.updateMany({
      where: { id: codeId, projectId },
      data: {
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.isActive !== undefined ? { isActive: changes.isActive } : {}),
        ...(changes.digitalFileIds ? { digitalFileIds: [...new Set(changes.digitalFileIds)] } : {}),
        ...(changes.maxRedemptions !== undefined ? { maxRedemptions: changes.maxRedemptions } : {}),
        ...(changes.expiresAt !== undefined ? { expiresAt: changes.expiresAt ? new Date(changes.expiresAt) : null } : {}),
        ...(changes.requireBackerNumber !== undefined ? { requireBackerNumber: changes.requireBackerNumber } : {}),
        ...(changes.qualifyingItems ? { qualifyingItems: [...new Set(changes.qualifyingItems)] } : {}),
        ...(changes.fileRules ? { fileRules: cleanFileRules(changes.fileRules, changes.digitalFileIds) ?? [] } : {}),
      },
    });
    if (updated.count === 0) return NextResponse.json({ error: "Code not found" }, { status: 404 });
    const row = await db.digitalAccessCode.findUnique({ where: { id: codeId } });
    return NextResponse.json({ code: row ? serialize(row, await fileNameMap(projectId)) : null });
  } catch (err) {
    log.error({ err: formatError(err) }, "update access code failed");
    return NextResponse.json({ error: "Failed to update access code" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const url = new URL(req.url);
    const projectId = url.searchParams.get("projectId") || "";
    const codeId = url.searchParams.get("codeId") || "";
    const project = await authorizedProject(session.user.id, projectId);
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const used = await db.digitalAccessGrant.count({ where: { accessCodeId: codeId } });
    if (used > 0) {
      return NextResponse.json(
        { error: `${used} ${used === 1 ? "person has" : "people have"} redeemed this code. Deleting it would take their files away — turn it off instead.` },
        { status: 400 }
      );
    }
    const res = await db.digitalAccessCode.deleteMany({ where: { id: codeId, projectId } });
    if (res.count === 0) return NextResponse.json({ error: "Code not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (err) {
    log.error({ err: formatError(err) }, "delete access code failed");
    return NextResponse.json({ error: "Failed to delete access code" }, { status: 500 });
  }
}
