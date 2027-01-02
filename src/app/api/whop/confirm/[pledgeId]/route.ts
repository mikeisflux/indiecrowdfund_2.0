import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { lookupWhopCartPayment, completePaidWhopPledge } from "@/lib/payments/whop/paid-carts";
import { resolveWhopSavedCard } from "@/lib/payments/whop/saved-cards";
import { commitWhopPledge } from "@/lib/payments/whop/commit-pledge";
import { logger } from "@/lib/logger";

const whopConfirmLogger = logger.child({ module: "whop-confirm" });

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const { pledgeId } = await params;
    const session = await auth();
    if (!session?.user?.id) {
      // A backer returning from their bank in a browser that is not signed
      // in. The payment is still recorded by the sweep.
      whopConfirmLogger.warn({ pledgeId }, "Whop confirm: caller is not signed in");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!pledgeId) {
      return NextResponse.json({ error: "Pledge ID required" }, { status: 400 });
    }

    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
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

    // A cart the cleanup closed (FAILED, never counted) can still have
    // been paid afterwards; anything else is not ours to confirm.
    const closedCart = pledge.status === "FAILED" && pledge.chargedImmediately && !pledge.confirmationEmailSent;
    if (pledge.status !== "PENDING" && !closedCart) {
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

    // Whop can take a few seconds to show a payment it has just taken.
    // Ask a few times before answering "not yet": a backer told their
    // payment is unconfirmed is a backer who pays again.
    let found = await lookupWhopCartPayment(pledge);
    for (let attempt = 0; attempt < 3 && found.state !== "paid" && found.state !== "refunded"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      found = await lookupWhopCartPayment(pledge);
    }
    if (found.state !== "paid") {
      // Unpaid, or Whop was unreachable, which must fail closed the same
      // way. A real payment is still recorded by the five-minute sweep
      // (settleWhopCarts), so refusing here never loses money, only
      // fabrication.
      whopConfirmLogger.warn(
        { pledgeId, checkoutId: pledge.whopCheckoutId, whop: found.state },
        "Whop confirm: no paid payment found for this checkout yet"
      );
      return NextResponse.json(
        {
          error:
            "We have not received confirmation of your payment from Whop yet. Do not pay again. If your payment went through, your pledge will appear in your backer dashboard within a few minutes.",
          pending: true,
        },
        { status: 409 }
      );
    }

    const done = await completePaidWhopPledge({ pledgeId: pledge.id, paymentId: found.paymentId, source: "whop-confirm" });
    if (!done.ok) {
      whopConfirmLogger.error({ pledgeId, err: done.error }, "Whop confirm: could not record the paid pledge");
      return NextResponse.json({ error: "Failed to confirm payment" }, { status: 500 });
    }
    if (done.duplicateOf) {
      // They already have a pledge on this campaign; this was a second
      // charge. It is flagged for a refund, not counted twice.
      return NextResponse.json({ success: true, duplicatePayment: true });
    }
    whopConfirmLogger.info({ pledgeId, alreadyCompleted: !done.completed }, "Whop pledge confirmed successfully");
    return NextResponse.json({ success: true });
  } catch (error) {
    whopConfirmLogger.error({ err: formatError(error) }, "Error confirming Whop pledge");
    return NextResponse.json({ error: "Failed to confirm payment" }, { status: 500 });
  }
}
