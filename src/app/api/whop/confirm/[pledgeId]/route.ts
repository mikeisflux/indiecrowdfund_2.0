import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { claimRewardSlot, claimAddonSlots, assignBackerNumber } from "@/lib/payments/rewards";
import { verifyWhopUpchargePayment } from "@/lib/payments/whop";
import { resolveWhopSavedCard } from "@/lib/payments/whop/saved-cards";
import { commitWhopPledge } from "@/lib/payments/whop/commit-pledge";
import { notifyPledgeReceived, notifyProjectFunded } from "@/lib/notifications";
import { sendPledgeConfirmationEmail, isEmailTypeEnabled } from "@/lib/email";
import { logger } from "@/lib/logger";

const whopConfirmLogger = logger.child({ module: "whop-confirm" });

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    if (!pledgeId) {
      return NextResponse.json({ error: "Pledge ID required" }, { status: 400 });
    }

    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      include: {
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            imageUrl: true,
            currency: true,
            goalAmount: true,
            currentAmount: true,
            creatorId: true,
            creator: { select: { vanityUrl: true } },
          },
        },
        user: { select: { id: true, email: true, name: true } },
        reward: { select: { id: true, title: true, amount: true } },
        addons: {
          select: {
            addonId: true,
            quantity: true,
            addon: { select: { title: true, amount: true } },
          },
        },
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    if (pledge.userId !== session.user.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (pledge.status === "COMPLETED") {
      return NextResponse.json({ success: true, alreadyCompleted: true });
    }

    if (pledge.status !== "PENDING") {
      return NextResponse.json({ error: "Pledge is not in a confirmable state" }, { status: 400 });
    }

    if (pledge.paymentProcessor !== "WHOP") {
      return NextResponse.json({ error: "Not a Whop pledge" }, { status: 400 });
    }

    // Verify with Whop that a real payment exists before completing.
    // This route used to flip any PENDING Whop pledge to COMPLETED on the
    // caller's say-so — no payment id, no Whop lookup — which let any
    // authenticated backer fabricate a "paid" pledge (inflating a campaign
    // toward funded and consuming limited reward slots) just by opening
    // checkout and then POSTing here. The webhook path is signature-
    // verified; the browser return path has to prove payment too.
    if (!pledge.whopCheckoutId) {
      return NextResponse.json(
        { error: "No Whop checkout found for this pledge" },
        { status: 400 }
      );
    }
    // All-or-Nothing below goal: the checkout saved a card and charged
    // nothing, so there is no payment to find. Prove the card was saved
    // (a succeeded setup intent for THIS checkout, read from Whop, never
    // taken from the browser) and commit the pledge. It stays PENDING and
    // is charged by the funded-campaign cron.
    if (!pledge.chargedImmediately) {
      if (pledge.confirmationEmailSent && pledge.whopPaymentMethodId) {
        return NextResponse.json({ success: true, savedCard: true, alreadyCommitted: true });
      }
      let lookup;
      try {
        const body = (await req.json().catch(() => null)) as { setupIntentId?: unknown } | null;
        lookup = await resolveWhopSavedCard({
          checkoutConfigId: pledge.whopCheckoutId,
          setupIntentId: typeof body?.setupIntentId === "string" ? body.setupIntentId : null,
          createdAfter: new Date(pledge.createdAt.getTime() - 60 * 60 * 1000),
        });
      } catch (err) {
        whopConfirmLogger.error({ err: String(err), pledgeId }, "Whop setup intent lookup failed");
        return NextResponse.json(
          { error: "We could not reach Whop to confirm your card. If you saved it, your pledge will be recorded automatically within a few minutes." },
          { status: 409 }
        );
      }
      if (lookup.status !== "succeeded") {
        return NextResponse.json(
          {
            error:
              lookup.status === "canceled"
                ? "Your card could not be saved. Please try again with a different card."
                : "Your card has not been confirmed by Whop yet. If you saved it, your pledge will be recorded automatically within a few minutes.",
          },
          { status: 409 }
        );
      }
      const commit = await commitWhopPledge({ pledgeId: pledge.id, card: lookup.card, source: "whop-confirm" });
      if (!commit.ok) {
        return NextResponse.json({ error: commit.error }, { status: 500 });
      }
      whopConfirmLogger.info({ pledgeId, alreadyCommitted: commit.alreadyCommitted }, "Whop saved-card pledge committed");
      return NextResponse.json({ success: true, savedCard: true, alreadyCommitted: commit.alreadyCommitted });
    }

    const verification = await verifyWhopUpchargePayment(pledge.whopCheckoutId);
    if (!verification.paid) {
      // Unpaid — or Whop was unreachable, which must fail closed the same
      // way. A real payment still lands via the signature-verified webhook,
      // so refusing here never loses money, only fabrication.
      return NextResponse.json(
        {
          error:
            "Payment not confirmed by Whop yet. If you completed payment, it will be recorded automatically within a few minutes.",
        },
        { status: 409 }
      );
    }

    // Atomically mark as completed (webhook may also do this — idempotent)
    const result = await db.pledge.updateMany({
      where: { id: pledgeId, confirmationEmailSent: false },
      data: {
        status: "COMPLETED",
        confirmationEmailSent: true,
        // Record the verified payment id so refunds work even if the
        // payment.succeeded webhook never lands.
        ...(verification.paymentId && !pledge.whopPaymentId
          ? { whopPaymentId: verification.paymentId }
          : {}),
      },
    });

    if (result.count === 0) {
      // Already processed (webhook beat us to it) — still return success
      return NextResponse.json({ success: true });
    }

    const updatedProject = await db.project.update({
      where: { id: pledge.projectId },
      data: {
        currentAmount: { increment: Number(pledge.amount) },
        backerCount: { increment: 1 },
      },
    });

    if (pledge.rewardId) {
      await claimRewardSlot(pledge.rewardId).catch(err =>
        whopConfirmLogger.error({ err: String(err) }, "claimRewardSlot failed")
      );
    }

    if (pledge.addons?.length) {
      await claimAddonSlots(
        pledge.addons.map((a: { addonId: string; quantity: number }) => ({ id: a.addonId, quantity: a.quantity }))
      ).catch(err =>
        whopConfirmLogger.error({ err: String(err) }, "claimAddonSlots failed")
      );
    }

    const whopBackerNumber = await assignBackerNumber(pledge.projectId, pledge.id).catch(err => {
      whopConfirmLogger.error({ err: String(err) }, "assignBackerNumber failed");
      return null;
    });

    await notifyPledgeReceived(pledge.projectId, pledge.project.creatorId, pledge.user.name || "A backer", Number(pledge.amount)).catch(
      err => whopConfirmLogger.error({ err: String(err) }, "notifyPledgeReceived failed")
    );

    const projectIsFunded = Number(updatedProject.currentAmount) >= Number(updatedProject.goalAmount);
    const justReachedGoal =
      projectIsFunded &&
      Number(updatedProject.currentAmount) - Number(pledge.amount) < Number(updatedProject.goalAmount);

    if (justReachedGoal) {
      await notifyProjectFunded(pledge.projectId).catch(err =>
        whopConfirmLogger.error({ err: String(err) }, "notifyProjectFunded failed")
      );
    }

    // Send confirmation email
    try {
      const pledgeConfirmEnabled = await isEmailTypeEnabled("pledgeConfirmation");
      if (pledgeConfirmEnabled && pledge.user.email) {
        const shippingData = pledge.shippingAddress
          ? (pledge.shippingAddress as Record<string, string>)
          : null;

        await sendPledgeConfirmationEmail(
          pledge.user.email,
          pledge.user.name || "Backer",
          pledge.project.title,
          pledge.project.slug,
          Number(pledge.amount),
          pledge.reward?.title || null,
          true, // chargedImmediately
          pledge.project.imageUrl,
          pledge.project.currency || "USD",
          [],
          shippingData
            ? {
                name: shippingData.name || null,
                address: shippingData.line1 || shippingData.address || null,
                city: shippingData.city || null,
                state: shippingData.state || null,
                postalCode: shippingData.postalCode || shippingData.zip || null,
                country: shippingData.country || null,
              }
            : null,
          pledge.project.creator.vanityUrl
            ? `/${pledge.project.creator.vanityUrl}/${pledge.project.slug}`
            : undefined,
          undefined,
          undefined,
          "PAYPAL", // closest analog for Whop (card payment)
          whopBackerNumber ?? undefined
        );

        await db.emailLog.create({
          data: {
            type: "PLEDGE_CONFIRMATION",
            recipientEmail: pledge.user.email,
            subject: `Your pledge to "${pledge.project.title}" is confirmed!`,
            userId: pledge.userId,
            projectId: pledge.project.id,
            pledgeId: pledge.id,
          },
        });
      }
    } catch (emailErr) {
      whopConfirmLogger.error({ err: String(emailErr) }, "Failed to send Whop confirmation email");
    }

    whopConfirmLogger.info({ pledgeId }, "Whop pledge confirmed successfully");
    return NextResponse.json({ success: true });
  } catch (error) {
    whopConfirmLogger.error({ err: formatError(error) }, "Error confirming Whop pledge");
    return NextResponse.json({ error: "Failed to confirm payment" }, { status: 500 });
  }
}
