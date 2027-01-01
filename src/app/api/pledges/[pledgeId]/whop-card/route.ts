import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { getWhopConfig } from "@/lib/payments/whop";
import { createWhopSetupCheckout, resolveWhopSavedCard } from "@/lib/payments/whop/saved-cards";
import { applyWhopCardUpdate, canReplaceWhopCard } from "@/lib/payments/whop/charge-pledge";

const log = logger.child({ module: "pledge-whop-card" });

export const dynamic = "force-dynamic";

/**
 * Replace the saved card on an All-or-Nothing pledge taken through Whop.
 *
 * POST { action: "start" }            open a Whop checkout that saves a card
 * POST { setupIntentId? }             confirm the card that checkout saved
 *
 * No card data passes through here: Whop's embedded checkout collects the
 * card, and we keep only Whop's payment method id. A pledge whose charge
 * was declined becomes chargeable again; one that had failed is restored.
 */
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
    const body = (await req.json().catch(() => ({}))) as { action?: unknown; setupIntentId?: unknown };

    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null, userId: session.user.id },
      select: {
        id: true,
        userId: true,
        projectId: true,
        status: true,
        paymentProcessor: true,
        chargedImmediately: true,
        whopPaymentMethodId: true,
        whopPaymentId: true,
        metadata: true,
        project: { select: { status: true } },
      },
    });
    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }
    if (!canReplaceWhopCard({ ...pledge, projectStatus: pledge.project.status })) {
      return NextResponse.json(
        { error: "The card on this pledge cannot be changed right now." },
        { status: 400 }
      );
    }

    const meta =
      pledge.metadata && typeof pledge.metadata === "object" && !Array.isArray(pledge.metadata)
        ? (pledge.metadata as Record<string, unknown>)
        : {};

    if (body.action === "start") {
      const config = await getWhopConfig();
      const checkout = await createWhopSetupCheckout({
        pledgeId: pledge.id,
        projectId: pledge.projectId,
        userId: pledge.userId,
        purpose: "pledge_card_update",
      });
      await db.pledge.update({
        where: { id: pledge.id },
        data: {
          metadata: {
            ...meta,
            whopCardUpdate: { checkoutId: checkout.sessionId, startedAt: new Date().toISOString() },
          },
        },
      });
      return NextResponse.json({ sessionId: checkout.sessionId, environment: config.environment });
    }

    // Confirm: find the card the update checkout saved. The checkout id
    // comes from our own record, never from the browser.
    const pending = meta.whopCardUpdate as { checkoutId?: string; startedAt?: string } | undefined;
    if (!pending?.checkoutId) {
      return NextResponse.json({ error: "No card update is in progress for this pledge." }, { status: 400 });
    }
    const lookup = await resolveWhopSavedCard({
      checkoutConfigId: pending.checkoutId,
      setupIntentId: typeof body.setupIntentId === "string" ? body.setupIntentId : null,
      createdAfter: pending.startedAt ? new Date(new Date(pending.startedAt).getTime() - 10 * 60 * 1000) : undefined,
    });
    if (lookup.status !== "succeeded") {
      return NextResponse.json(
        {
          error:
            lookup.status === "canceled"
              ? "That card could not be saved. Please try a different card."
              : "Whop has not confirmed your card yet. If you saved it, it will be applied automatically within a few minutes.",
        },
        { status: 409 }
      );
    }
    const result = await applyWhopCardUpdate({ pledgeId: pledge.id, card: lookup.card, source: "backer" });
    if (!result.ok) {
      return NextResponse.json({ error: "The card on this pledge cannot be changed right now." }, { status: 409 });
    }
    log.info({ pledgeId: pledge.id, status: result.status }, "Backer replaced the Whop card on a pledge");
    return NextResponse.json({ success: true, status: result.status });
  } catch (error) {
    log.error({ err: formatError(error) }, "whop-card route failed");
    return NextResponse.json({ error: "Could not update the card. Please try again." }, { status: 500 });
  }
}
