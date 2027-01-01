import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const pledgesCheckLogger = logger.child({ module: "pledges-check" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// Check if user has an existing pledge for a project
export async function GET(req: NextRequest) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ hasPledge: false, pledge: null });
    }

    const { searchParams } = new URL(req.url);
    const projectId = searchParams.get("projectId");

    if (!projectId) {
      return NextResponse.json({ error: "Project ID required" }, { status: 400 });
    }

    // Get project to check if funded
    const project = await db.project.findFirst({ where: { id: projectId, deletedAt: null },
      select: { currentAmount: true, goalAmount: true, status: true },
    });

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    const isFunded = Number(project.currentAmount) >= Number(project.goalAmount) || project.status === "FUNDED";

    // Find any CONFIRMED pledge for this user/project. Includes:
    //   - COMPLETED pledges (any processor)
    //   - PENDING pledges with Stripe payment method saved (AoN Stripe)
    // Note: PayPal PENDING pledges are NOT included — paypalOrderId
    // just means checkout was initiated, not that the user approved
    // payment. Only COMPLETED counts for PayPal.
    //
    // House convention: `NOT: { field: null }` rather than `{ field: { not: null } }` on nullable // fields (both work on the installed Prisma 7.7; this form is what the codebase uses).
    const activePledge = await db.pledge.findFirst({
      where: {
        userId: session.user.id,
        projectId,
        deletedAt: null,
        OR: [
          { status: "COMPLETED" },
          {
            status: "PENDING",
            NOT: { stripePaymentMethodId: null },
          },
          // DivinityCoin AoN committed pledges: card saved, counted in
          // totals, charge deferred to the success cron. These are the
          // platform's primary backers and were invisible to this check —
          // they saw "Back this project" and dead-ended on a re-pledge.
          {
            status: "PENDING",
            confirmationEmailSent: true,
            NOT: { divinityCoinPaymentMethodId: null },
          },
          // The same saved-card pledge, with the card held at Whop.
          {
            status: "PENDING",
            confirmationEmailSent: true,
            NOT: { whopPaymentMethodId: null },
          },
        ],
      },
      include: {
        reward: {
          select: {
            id: true,
            title: true,
            amount: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    if (activePledge) {
      // Check if this might be an incomplete recent checkout
      // (payment method saved but user may have closed browser before success page)
      const isRecentPledge = activePledge.createdAt > new Date(Date.now() - 5 * 60 * 1000);
      const needsConfirmation = activePledge.status === "PENDING" &&
                                !activePledge.confirmationEmailSent &&
                                isRecentPledge;

      if (needsConfirmation) {
        // Recent pledge without confirmation - show as checkout in progress
        return NextResponse.json({
          hasPledge: true,
          checkoutInProgress: true,
          isFunded,
          pledge: {
            id: activePledge.id,
            amount: Number(activePledge.amount),
            status: "CHECKOUT_IN_PROGRESS",
            reward: activePledge.reward ? {
              id: activePledge.reward.id,
              title: activePledge.reward.title,
              amount: Number(activePledge.reward.amount),
            } : null,
            createdAt: activePledge.createdAt,
            canCancel: true,
            canIncrease: false,
          },
        });
      }

      // Confirmed pledge - either completed, or pending with confirmation, or old pledge
      return NextResponse.json({
        hasPledge: true,
        isFunded,
        pledge: {
          id: activePledge.id,
          amount: Number(activePledge.amount),
          status: activePledge.status,
          reward: activePledge.reward ? {
            id: activePledge.reward.id,
            title: activePledge.reward.title,
            amount: Number(activePledge.reward.amount),
          } : null,
          createdAt: activePledge.createdAt,
          // Can only cancel if project is NOT funded and pledge is pending
          canCancel: !isFunded && activePledge.status === "PENDING",
          // Can always add more to pledge
          canIncrease: true,
        },
      });
    }

    // Check for pledges in progress (checkout started, no payment method saved)
    // Includes: Stripe intents in progress, or PayPal orders created but not yet approved
    const pendingCheckout = await db.pledge.findFirst({
      where: {
        userId: session.user.id,
        projectId,
        status: "PENDING",
        deletedAt: null,
        stripePaymentMethodId: null,
        // Has an intent / order / session (checkout was started)
        OR: [
          { NOT: { stripeSetupIntentId: null } },
          { NOT: { stripePaymentIntentId: null } },
          { NOT: { paypalOrderId: null } },
          { NOT: { divinityCoinSetupIntentId: null } },
          { NOT: { divinityCoinPaymentId: null } },
          { NOT: { divinityCoinCheckoutSessionId: null } },
          { NOT: { whopCheckoutId: null } },
        ],
        // Created within last 30 minutes
        createdAt: {
          gte: new Date(Date.now() - 30 * 60 * 1000),
        },
      },
      include: {
        reward: {
          select: {
            id: true,
            title: true,
            amount: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    if (pendingCheckout) {
      return NextResponse.json({
        hasPledge: true,
        checkoutInProgress: true,
        isFunded,
        pledge: {
          id: pendingCheckout.id,
          amount: Number(pendingCheckout.amount),
          status: "CHECKOUT_IN_PROGRESS",
          reward: pendingCheckout.reward ? {
            id: pendingCheckout.reward.id,
            title: pendingCheckout.reward.title,
            amount: Number(pendingCheckout.reward.amount),
          } : null,
          createdAt: pendingCheckout.createdAt,
          canCancel: true, // Can cancel checkout in progress
          canIncrease: false, // Must complete checkout first
        },
      });
    }

    return NextResponse.json({ hasPledge: false, pledge: null, isFunded });
  } catch (error) {
    pledgesCheckLogger.error({ err: formatError(error) }, "Check pledge error:");
    return NextResponse.json(
      { error: "Failed to check pledge status" },
      { status: 500 }
    );
  }
}
