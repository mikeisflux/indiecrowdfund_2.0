import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { chargeWhopSavedPledge } from "@/lib/payments/whop/charge-pledge";
import { readDescriptorAck } from "@/lib/payments/descriptor-ack";
import { getCustomerOrigin } from "@/lib/payments/customer-origin";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { z } from "zod";
import {
  chargeDcSavedPaymentMethod,
  handlePaymentSucceeded,
  readDcChargeState,
  nextAttemptKey,
  withDcChargeState,
} from "@/lib/payments/divinitycoin";
import { distributeReadyFilesForProject } from "@/lib/fulfillment/auto-distribute";

const log = logger.child({ module: "backer-lock-order" });

export const dynamic = "force-dynamic";

const addressSchema = z
  .object({
    fullName: z.string().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    line1: z.string().min(1),
    line2: z.string().optional(),
    city: z.string().min(1),
    region: z.string().optional(),
    postalCode: z.string().min(1),
    country: z.string().min(1),
    phone: z.string().optional(),
  })
  .passthrough();

const postSchema = z.object({
  action: z.enum(["approve", "decline"]),
  shippingAddress: addressSchema.optional(),
});

async function loadOwnedPledge(pledgeId: string, userId: string) {
  const pledge = await db.pledge.findUnique({
    where: { id: pledgeId },
    include: {
      project: { select: { id: true, title: true, paymentProcessor: true, slug: true } },
      reward: { select: { title: true, amount: true, shippingType: true } },
      addons: { include: { addon: { select: { title: true, shippingType: true } } } },
    },
  });
  if (!pledge || pledge.deletedAt) return { error: "Pledge not found", status: 404 as const };
  if (pledge.userId !== userId) return { error: "Access denied", status: 403 as const };
  return { pledge };
}

// Whether this order physically ships: the main reward ships, or any add-on
// ships. A digital-only order (digital reward + digital add-ons) needs no
// address, so we don't force one on the confirm/lock page.
function orderRequiresShipping(pledge: {
  reward: { shippingType: string } | null;
  addons: { addon: { shippingType: string } | null }[];
}): boolean {
  const rewardShips = pledge.reward ? pledge.reward.shippingType !== "NO_SHIPPING" : false;
  const addonShips = pledge.addons.some((a) => a.addon && a.addon.shippingType !== "NO_SHIPPING");
  return rewardShips || addonShips;
}

// GET — order summary for the approval page.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ pledgeId: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { pledgeId } = await params;

    const res = await loadOwnedPledge(pledgeId, session.user.id);
    if ("error" in res) return NextResponse.json({ error: res.error }, { status: res.status });
    const { pledge } = res;

    return NextResponse.json({
      pledge: {
        id: pledge.id,
        amount: Number(pledge.amount),
        currency: "USD",
        lockStatus: pledge.orderLockStatus,
        lockedAt: pledge.orderLockedAt,
        alreadyPaid: pledge.status === "COMPLETED",
        requiresShipping: orderRequiresShipping(pledge),
        shippingAddress: pledge.shippingAddress ?? null,
        reward: pledge.reward ? { title: pledge.reward.title, amount: Number(pledge.reward.amount) } : null,
        addons: pledge.addons.map((a: (typeof pledge.addons)[number]) => ({ title: a.addon?.title || "Add-on", quantity: a.quantity, amount: Number(a.amount) })),
      },
      project: { id: pledge.project.id, title: pledge.project.title, slug: pledge.project.slug },
    });
  } catch (error) {
    log.error({ err: formatError(error) }, "lock-order GET failed");
    return NextResponse.json({ error: "Failed to load order" }, { status: 500 });
  }
}

// POST — approve (confirm address + charge + lock) or decline.
export async function POST(req: NextRequest, { params }: { params: Promise<{ pledgeId: string }> }) {
  try {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const { pledgeId } = await params;
    const { action, shippingAddress } = postSchema.parse(await req.json());

    const res = await loadOwnedPledge(pledgeId, session.user.id);
    if ("error" in res) return NextResponse.json({ error: res.error }, { status: res.status });
    const { pledge } = res;

    if (pledge.orderLockStatus === "LOCKED") {
      return NextResponse.json({ error: "This order is already locked.", alreadyLocked: true }, { status: 409 });
    }

    // ---- Decline ----
    if (action === "decline") {
      await db.pledge.update({
        where: { id: pledge.id },
        data: { orderLockStatus: "DECLINED", orderLockDeclinedAt: new Date() },
      });
      await db.fulfillmentActivity
        .create({
          data: { projectId: pledge.projectId, pledgeId: pledge.id, userId: session.user.id, type: "ORDER_LOCK_DECLINED", title: "Backer declined the order lock request" },
        })
        .catch(() => {});
      return NextResponse.json({ success: true, declined: true });
    }

    // ---- Approve ----
    // The typed statement-descriptor acknowledgement (with IP) must be on
    // file before this route runs a charge. The page gates the button on
    // it; this is the hard stop for anything that skips the page.
    if (!pledge.chargedImmediately && pledge.status !== "COMPLETED" && !readDescriptorAck(pledge.metadata)) {
      return NextResponse.json(
        { error: "Please confirm the statement descriptor before locking your order.", code: "DESCRIPTOR_ACK_REQUIRED" },
        { status: 400 }
      );
    }

    // Only physical orders need an address. A digital-only order (digital
    // reward + digital add-ons) locks without one.
    if (orderRequiresShipping(pledge) && !shippingAddress && !pledge.shippingAddress) {
      return NextResponse.json({ error: "A shipping address is required to lock your order." }, { status: 400 });
    }

    // Charge, per processor capability:
    //   - already COMPLETED  -> nothing to charge
    //   - DivinityCoin saved card -> off-session charge now
    //   - anything else -> freeze only; charged on the normal funding schedule
    let charged = pledge.status === "COMPLETED";
    let chargeNote = "";
    // The pledge's own processor, not the campaign's: with payment routing
    // one campaign holds saved cards on more than one.
    const processor = pledge.paymentProcessor || pledge.project.paymentProcessor || "STRIPE";

    if (!charged && processor === "DIVINITYCOIN" && pledge.divinityCoinPaymentMethodId) {
      // Atomic claim so we don't race the funded-campaign cron / double-charge.
      const claim = await db.pledge.updateMany({
        where: { id: pledge.id, status: "PENDING", chargedImmediately: false, divinityCoinPaymentId: null, deletedAt: null },
        data: { chargedImmediately: true },
      });
      if (claim.count === 1) {
        // Same idempotency contract as the funded-campaign cron: Stripe
        // caches a decline for 24h against the key, so whatever happens here
        // decides whether the cron's next attempt reaches the bank. Advance
        // the key on a decline, hold it on a thrown error.
        const chargeState = readDcChargeState(pledge.metadata);
        try {
          const charge = await chargeDcSavedPaymentMethod({
            platformUserId: pledge.userId,
            paymentMethodId: pledge.divinityCoinPaymentMethodId,
            amount: Math.round(Number(pledge.amount) * 100),
            currency: "usd",
            pledgeId: pledge.id,
            idempotencyKey: chargeState.attemptKey,
            projectId: pledge.projectId,
            description: `Order lock — ${pledge.project.title}`,
            ...getCustomerOrigin(req),
          });
          if (charge.success && charge.status === "succeeded" && charge.paymentIntentId) {
            // Full completion: transaction row, stats, backer number, email.
            await handlePaymentSucceeded({
              pledgeId: pledge.id,
              paymentId: charge.paymentIntentId,
            } as Parameters<typeof handlePaymentSucceeded>[0]);
            charged = true;
            await db.pledge
              .update({
                where: { id: pledge.id },
                data: { metadata: withDcChargeState(pledge.metadata, null) },
              })
              .catch(() => null);
          } else {
            // Roll the claim back so the cron can retry later — with a fresh
            // key, or it would just replay this same cached decline.
            await db.pledge.updateMany({
              where: { id: pledge.id },
              data: {
                chargedImmediately: false,
                metadata: withDcChargeState(pledge.metadata, {
                  attemptKey: nextAttemptKey(chargeState.attemptKey),
                }),
              },
            });
            return NextResponse.json(
              { error: charge.error || "Your card was declined. Please update your payment method and try again." },
              { status: 402 }
            );
          }
        } catch (chargeErr) {
          // On a thrown error the charge may or may not have landed — do NOT
          // mark failed and do NOT advance the key; release the claim, record
          // that the outcome is unknown, and let the cron confirm via
          // lookup-payment before it charges anything again.
          await db.pledge.updateMany({
            where: { id: pledge.id },
            data: {
              chargedImmediately: false,
              metadata: withDcChargeState(pledge.metadata, {
                attemptKey: chargeState.attemptKey,
                uncertainSince: chargeState.uncertainSince ?? new Date().toISOString(),
              }),
            },
          });
          log.error({ err: String(chargeErr), pledgeId: pledge.id }, "DC lock charge threw");
          return NextResponse.json({ error: "Payment could not be processed right now. Please try again shortly." }, { status: 502 });
        }
      } else {
        // Someone already claimed/charged it (or it just completed) — treat as paid.
        charged = true;
      }
    } else if (!charged && processor === "WHOP" && pledge.whopPaymentMethodId && pledge.whopMemberId) {
      // Whop saved card: charge it now. The attempt (claim, charge and the
      // write for each outcome) is shared with the funded-campaign cron. A
      // decline here is shown to the backer and does not use up one of the
      // automatic retries.
      const charge = await chargeWhopSavedPledge(pledge.id, { autoRetry: true, countRetry: false, source: "order-lock" });
      if (charge.outcome === "paid") {
        charged = true;
      } else if (charge.outcome === "pending") {
        chargeNote = "Your order is locked. Your payment is processing and will be confirmed shortly.";
      } else if (charge.outcome === "declined") {
        return NextResponse.json(
          { error: "Your card was declined. Please update your payment method and try again." },
          { status: 402 }
        );
      } else if (charge.outcome === "unknown") {
        log.error({ pledgeId: pledge.id, reason: charge.reason }, "Whop lock charge: no answer");
        return NextResponse.json({ error: "Payment could not be processed right now. Please try again shortly." }, { status: 502 });
      } else {
        // Skipped: another worker holds the charge, or it just completed.
        const now = await db.pledge.findUnique({ where: { id: pledge.id }, select: { status: true } });
        charged = now?.status === "COMPLETED";
        if (!charged) chargeNote = "Your order is locked. Your payment is processing and will be confirmed shortly.";
      }
    } else if (!charged) {
      chargeNote = "Your order is locked. Payment will be collected on the normal schedule for this campaign.";
    }

    // Freeze + confirm: save address and mark locked. The survey is a
    // separate step and stays due — a lock confirms WHAT ships and WHERE,
    // the survey collects variants and answers. Marking locked backers
    // survey-complete here used to hide them from every survey send and
    // reminder, so campaigns run on Order Lock never collected a survey.
    await db.pledge.update({
      where: { id: pledge.id },
      data: {
        orderLockStatus: "LOCKED",
        orderLockedAt: new Date(),
        ...(shippingAddress ? { shippingAddress } : {}),
      },
    });

    await db.fulfillmentActivity
      .create({
        data: { projectId: pledge.projectId, pledgeId: pledge.id, userId: session.user.id, type: "ORDER_LOCK_APPROVED", title: charged ? "Backer locked & paid for their order" : "Backer locked their order" },
      })
      .catch(() => {});

    // If the creator has already run "Process Distribution" for this campaign,
    // this newly-locked backer now qualifies — deliver those files to them
    // automatically so the creator doesn't have to re-process. Best-effort:
    // a delivery hiccup must not fail the lock itself.
    try {
      await distributeReadyFilesForProject(pledge.projectId, { pledgeId: pledge.id });
    } catch (err) {
      log.error({ err: String(err), pledgeId: pledge.id }, "auto-distribute on lock failed");
    }

    return NextResponse.json({ success: true, locked: true, charged, note: chargeNote || undefined });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Invalid request", details: error.issues }, { status: 400 });
    }
    log.error({ err: formatError(error) }, "lock-order POST failed");
    return NextResponse.json({ error: "Failed to lock order" }, { status: 500 });
  }
}
