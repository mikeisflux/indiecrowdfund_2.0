import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { loadCreatorFundedRefunds } from "@/lib/payouts/project-balance";
import { completeFundedRefundRemainder, resolveFundedRefundReview } from "@/lib/payments/creator-funded-refund";

const log = logger.child({ module: "admin-creator-funded-refunds" });

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const session = await auth();
  if (!session?.user?.id) return null;
  const user = await db.user.findFirst({ where: { id: session.user.id, deletedAt: null }, select: { id: true, role: true } });
  if (user?.role !== "SUPER_ADMIN") return null;
  return user;
}

// GET ?projectId= — creator-funded refunds for one campaign (payouts
// dialog). Without projectId, every record awaiting review platform-wide.
export async function GET(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const projectId = new URL(req.url).searchParams.get("projectId");
  if (projectId) {
    const map = await loadCreatorFundedRefunds([projectId]);
    return NextResponse.json({ refunds: map.get(projectId) ?? [] });
  }
  const review = await db.creatorFundedRefund.findMany({
    where: { status: "NEEDS_REVIEW" },
    select: { projectId: true },
    distinct: ["projectId"],
  });
  const ids = review.map((r: { projectId: string }) => r.projectId);
  const map = await loadCreatorFundedRefunds(ids);
  const refunds = [...map.values()].flat().filter((r) => r.status === "NEEDS_REVIEW");
  return NextResponse.json({ refunds });
}

// POST { recordId, action: "complete" } — send what a stalled DivinityCoin
// refund still owes the backer and finish the bookkeeping.
// POST { recordId, refunded: boolean, note } — an admin checked the
// processor for a record parked NEEDS_REVIEW and says what happened.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin();
  if (!admin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    const body = await req.json().catch(() => ({}));
    const recordId = typeof body.recordId === "string" ? body.recordId : "";
    if (body.action === "complete") {
      if (!recordId) return NextResponse.json({ error: "recordId is required" }, { status: 400 });
      const res = await completeFundedRefundRemainder(recordId, admin.id);
      if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
      return NextResponse.json({ ok: true, sent: res.sent });
    }
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (!recordId || typeof body.refunded !== "boolean") {
      return NextResponse.json({ error: "recordId and refunded (true/false) are required" }, { status: 400 });
    }
    if (!note) return NextResponse.json({ error: "A note is required: what did the processor show?" }, { status: 400 });
    const res = await resolveFundedRefundReview(recordId, admin.id, body.refunded, note);
    if (!res.ok) return NextResponse.json({ error: res.error }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    log.error({ err: formatError(err) }, "resolve creator-funded refund failed");
    return NextResponse.json({ error: "Failed to resolve" }, { status: 500 });
  }
}
