import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { loadPullInState } from "@/lib/fulfillment/backer-pull-in";
import { buildClaimGuideDocx } from "@/lib/guides/claim-guide";

const log = logger.child({ module: "indiekit-claim-guide" });

export const dynamic = "force-dynamic";

// GET /api/creator/indiekit/kickstarter-backers/guide?projectId=&contactEmail=
// The backer claim guide as a Word file: how to redeem this campaign's
// Kickstarter pull-in code, with the real code and the real file list.
// The creator emails it out or sells it as a digital download elsewhere.
export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const url = new URL(req.url);
    const projectId = url.searchParams.get("projectId") || "";
    const contactParam = (url.searchParams.get("contactEmail") || "").trim().slice(0, 200);

    const project = await db.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
        OR: [{ creatorId: session.user.id }, { collaborators: { some: { userId: session.user.id, status: "ACCEPTED" } } }],
      },
      select: { id: true, title: true, slug: true, contactEmail: true, creator: { select: { name: true } } },
    });
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 404 });

    const state = await loadPullInState(projectId);
    if (!state.code) {
      return NextResponse.json({ error: "Import your Kickstarter backer report first. The code is created from it." }, { status: 400 });
    }
    const files = state.files.filter((f) => f.items.length > 0);
    if (files.length === 0) {
      return NextResponse.json({ error: "No uploaded file is matched to a Kickstarter item yet. Match at least one file, then download the guide." }, { status: 400 });
    }

    const contactEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactParam) ? contactParam : project.contactEmail || null;
    const buffer = await buildClaimGuideDocx({
      projectTitle: project.title.trim(),
      creatorName: project.creator?.name?.trim() || "the creator",
      code: state.code.code,
      contactEmail,
      files: files.map((f) => ({ name: f.displayName, size: f.size, isPdf: f.isPdf })),
    });

    const safeSlug = project.slug.replace(/[^a-z0-9-]/gi, "").slice(0, 60) || "campaign";
    log.info({ projectId, actorId: session.user.id, files: files.length }, "Claim guide generated");
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": `attachment; filename="${safeSlug}-how-to-claim-your-digital-rewards.docx"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    log.error({ err: formatError(err) }, "claim guide generation failed");
    return NextResponse.json({ error: "Could not build the guide. Try again." }, { status: 500 });
  }
}
