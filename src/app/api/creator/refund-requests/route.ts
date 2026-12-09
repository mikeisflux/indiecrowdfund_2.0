import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { isCampaignClosedForRefunds } from "@/lib/payments/refund-policy";

const refundRequestsLogger = logger.child({ module: "creator-refund-requests" });

export const dynamic = "force-dynamic";

// GET /api/creator/refund-requests?projectId=xxx
// Returns all refund requests for projects owned by (or collaborated on by) the creator
export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId");
    const status = searchParams.get("status"); // PENDING | APPROVED | DENIED | all

    // Find projects the user owns or collaborates on
    const ownedProjectIds = (
      await db.project.findMany({
        where: { creatorId: session.user.id, deletedAt: null },
        select: { id: true },
      })
    ).map((p) => p.id);

    const collaboratedProjectIds = (
      await db.projectCollaborator.findMany({
        where: { userId: session.user.id, status: "ACCEPTED" },
        select: { projectId: true },
      })
    ).map((c: { projectId: string }) => c.projectId);

    const authorizedProjectIds = [...new Set([...ownedProjectIds, ...collaboratedProjectIds])];

    if (authorizedProjectIds.length === 0) {
      return NextResponse.json({ refundRequests: [] });
    }

    const where: Record<string, unknown> = {
      projectId: projectId
        ? authorizedProjectIds.includes(projectId)
          ? projectId
          : { in: [] }
        : { in: authorizedProjectIds },
    };

    if (status && status !== "all") {
      const validStatuses = ["PENDING", "APPROVED", "DENIED"];
      const normalizedStatus = status.toUpperCase();
      if (!validStatuses.includes(normalizedStatus)) {
        return NextResponse.json({ error: "Invalid status filter" }, { status: 400 });
      }
      where.status = normalizedStatus;
    }

    const refundRequests = await db.refundRequest.findMany({
      where,
      include: {
        user: { select: { id: true, name: true, email: true } },
        pledge: {
          select: {
            id: true,
            amount: true,
            paymentProcessor: true,
            status: true,
          },
        },
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            status: true,
            endDate: true,
            creator: { select: { role: true } },
            chargebackCard: { select: { cardBrand: true, cardLastFour: true, expMonth: true, expYear: true, divinityCoinPaymentMethodId: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Approving on a closed campaign charges the creator's protection card
    // first; the tab tells them so before they press the button.
    const now = new Date();
    return NextResponse.json({
      refundRequests: refundRequests.map((rr: typeof refundRequests[number]) => {
        const closed = isCampaignClosedForRefunds(rr.project);
        const card = rr.project.chargebackCard;
        const role = rr.project.creator.role;
        const expired = !!card && (card.expYear < now.getFullYear() || (card.expYear === now.getFullYear() && card.expMonth < now.getMonth() + 1));
        return {
          ...rr,
          pledge: rr.pledge ? { ...rr.pledge, amount: Number(rr.pledge.amount) } : null,
          project: {
            id: rr.project.id,
            title: rr.project.title,
            slug: rr.project.slug,
            closedForRefunds: closed,
            cardChargeWaived: closed && (role === "ADMIN" || role === "SUPER_ADMIN"),
            fundingCard: card
              ? { brand: card.cardBrand, lastFour: card.cardLastFour, expMonth: card.expMonth, expYear: card.expYear, vaulted: !!card.divinityCoinPaymentMethodId, expired }
              : null,
          },
        };
      }),
    });
  } catch (error) {
    refundRequestsLogger.error({ err: formatError(error) }, "Error fetching refund requests");
    return NextResponse.json({ error: "Failed to fetch refund requests" }, { status: 500 });
  }
}
