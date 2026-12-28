import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { auditLog } from "@/lib/audit";
import { getProjectStats } from "@/lib/stats";
import { sendCheckoutInviteEmail } from "@/lib/email";
import {
  buildCheckoutInvite,
  canResendInvite,
  inviteBlockedReason,
  readCheckoutInvite,
} from "@/lib/pledges/checkout-invite";

const log = logger.child({ module: "indiekit-checkout-invites" });

export const dynamic = "force-dynamic";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

// POST /api/creator/indiekit/checkout-invites
//   { projectId, pledgeIds?: string[], all?: boolean }
// Invites people whose checkout failed to try again. Each invite is stored
// on the failed pledge and, while active, lets that person check out even
// though the campaign has closed (see lib/pledges/checkout-invite).
const schema = z.object({
  projectId: z.string().min(1),
  pledgeIds: z.array(z.string().min(1)).max(500).optional(),
  all: z.boolean().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const parsed = schema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message || "Invalid request" }, { status: 400 });
    }
    const { projectId, pledgeIds, all } = parsed.data;
    if (!all && (!pledgeIds || pledgeIds.length === 0)) {
      return NextResponse.json({ error: "Pick at least one failed checkout to invite" }, { status: 400 });
    }

    const project = await db.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
        OR: [{ creatorId: session.user.id }, { collaborators: { some: { userId: session.user.id, status: "ACCEPTED" } } }],
      },
      select: {
        id: true,
        title: true,
        slug: true,
        status: true,
        campaignType: true,
        paymentProcessor: true,
        goalAmount: true,
        endDate: true,
        creator: { select: { name: true, vanityUrl: true } },
      },
    });
    if (!project) return NextResponse.json({ error: "Project not found or access denied" }, { status: 403 });

    const liveRaised = (await getProjectStats(project.id)).currentAmount;
    const blocked = inviteBlockedReason(project, liveRaised);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });

    const failed = await db.pledge.findMany({
      where: { projectId, status: "FAILED", deletedAt: null, ...(all ? {} : { id: { in: pledgeIds } }) },
      orderBy: { createdAt: "desc" },
      take: 500,
      select: {
        id: true,
        userId: true,
        amount: true,
        metadata: true,
        user: { select: { email: true, name: true } },
        reward: { select: { id: true, title: true, isEnded: true } },
      },
    });
    if (failed.length === 0) return NextResponse.json({ error: "No failed checkouts found" }, { status: 404 });

    // Anyone who has since backed needs no invite.
    const userIds = [...new Set(failed.map((p: { userId: string }) => p.userId))];
    const backed = await db.pledge.findMany({
      where: {
        projectId,
        userId: { in: userIds },
        deletedAt: null,
        OR: [{ status: "COMPLETED" }, { status: "PENDING", confirmationEmailSent: true }],
      },
      select: { userId: true },
    });
    const backedUserIds = new Set(backed.map((b: { userId: string }) => b.userId));

    const projectPath = project.creator?.vanityUrl ? `/projects/${project.creator.vanityUrl}/${project.slug}` : `/projects/${project.slug}`;
    const campaignClosed = !!(project.endDate && new Date(project.endDate) < new Date()) || project.status === "FUNDED";
    const creatorName = project.creator?.name || "The creator";
    const now = new Date();

    let sent = 0;
    const skipped: { pledgeId: string; name: string; reason: string }[] = [];
    const emailedUsers = new Set<string>();

    for (const p of failed) {
      const name = p.user?.name || p.user?.email || "Unknown";
      if (!p.user?.email) {
        skipped.push({ pledgeId: p.id, name, reason: "No email address on the account" });
        continue;
      }
      if (backedUserIds.has(p.userId)) {
        skipped.push({ pledgeId: p.id, name, reason: "Has backed successfully since" });
        continue;
      }
      // One email per person per send, even if they failed twice.
      if (emailedUsers.has(p.userId)) {
        skipped.push({ pledgeId: p.id, name, reason: "Already invited in this send (same person, earlier attempt)" });
        continue;
      }
      const previous = readCheckoutInvite(p.metadata);
      if (!canResendInvite(previous, now)) {
        skipped.push({ pledgeId: p.id, name, reason: "Invited less than 24 hours ago" });
        emailedUsers.add(p.userId);
        continue;
      }

      const invite = buildCheckoutInvite(session.user.id, previous, now);
      const meta = (p.metadata && typeof p.metadata === "object" ? p.metadata : {}) as Record<string, unknown>;
      try {
        await db.pledge.update({ where: { id: p.id }, data: { metadata: { ...meta, checkoutInvite: { ...invite } } } });
        // An ended tier can't be bought; send them to the tier list instead.
        const rewardParam = p.reward && !p.reward.isEnded ? `?reward=${encodeURIComponent(p.reward.id)}` : "";
        await sendCheckoutInviteEmail({
          email: p.user.email,
          backerName: p.user.name || "",
          projectTitle: project.title,
          creatorName,
          checkoutUrl: `${APP_URL}${projectPath}/pledge${rewardParam}`,
          rewardTitle: p.reward && !p.reward.isEnded ? p.reward.title : null,
          amount: Number(p.amount),
          expiresAt: new Date(invite.expiresAt),
          campaignClosed,
        });
        emailedUsers.add(p.userId);
        sent++;
      } catch (err) {
        log.error({ err: formatError(err), pledgeId: p.id }, "checkout invite failed");
        skipped.push({ pledgeId: p.id, name, reason: "The email could not be sent. Try again." });
      }
    }

    auditLog({
      action: "CHECKOUT_INVITE_SENT",
      actorId: session.user.id,
      actorEmail: session.user.email || undefined,
      targetId: projectId,
      targetType: "PROJECT",
      details: { sent, skipped: skipped.length, campaignClosed },
    });
    log.info({ projectId, actorId: session.user.id, sent, skipped: skipped.length }, "Checkout invites sent");

    return NextResponse.json({ success: true, sent, skipped });
  } catch (err) {
    log.error({ err: formatError(err) }, "checkout invites POST failed");
    return NextResponse.json({ error: "Could not send the invites. Try again." }, { status: 500 });
  }
}
