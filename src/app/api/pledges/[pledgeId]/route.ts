import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const pledgesLogger = logger.child({ module: "pledges" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { releaseAddonSlots } from "@/lib/payments/rewards";
import { reconcileStretchGoalsForPledge } from "@/lib/rewards/stretch-goals";
import { getDivinityCoinConfig } from "@/lib/payments/divinitycoin";
import { refundDcPledge } from "@/lib/payments/divinitycoin/pledge-refunds";
import { notifyPledgeModified, notifyPledgeCancelled } from "@/lib/notifications/pledge-notifications";
import { getPayPalConfig, getPayPalAccessToken } from "@/lib/payments/paypal";
import { getWhopClient } from "@/lib/payments/whop";

export const dynamic = "force-dynamic";

// Helper to apply modification changes (reward swap, addon swap, amount update)
async function applyModificationChanges(
  pledgeId: string,
  pledge: { rewardId: string | null; projectId: string; amount: number | { toNumber?: () => number }; confirmationEmailSent?: boolean },
  rewardId: string | undefined,
  addonsWithQuantity: { id: string; quantity: number }[],
  addonIdList: string[],
  newAmount: number,
  amountDiff: number
) {
  // Slot and counter adjustments only apply to a COUNTED pledge
  // (confirmationEmailSent). An uncounted PENDING cart never claimed a
  // slot or contributed to currentAmount, so moving them here freed
  // phantom inventory and shifted the public total by money that was
  // never counted. Same guard the increase action already uses.
  const counted = !!pledge.confirmationEmailSent;

  // If changing reward, update claimed counts
  if (counted && pledge.rewardId && pledge.rewardId !== rewardId) {
    await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`;
  }

  if (counted && rewardId && rewardId !== "no-reward" && pledge.rewardId !== rewardId) {
    await db.reward.update({
      where: { id: rewardId },
      data: { quantityClaimed: { increment: 1 } },
    });
  }

  // Delete old addon associations
  await db.pledgeAddon.deleteMany({
    where: { pledgeId },
  });

  // Create new addon associations with quantities
  let newAddonsAmount = 0;
  if (addonsWithQuantity.length > 0) {
    const addonRecords = await db.reward.findMany({
      where: { id: { in: addonIdList }, type: "ADDON" },
      select: { id: true, amount: true },
    });
    const addonPriceMap = new Map<string, number>(
      addonRecords.map((a: { id: string; amount: number }) => [a.id, Number(a.amount)])
    );

    const addonRows = addonsWithQuantity.map((addon) => ({
      pledgeId,
      addonId: addon.id,
      quantity: addon.quantity,
      amount: (addonPriceMap.get(addon.id) ?? 0) * addon.quantity,
    }));
    newAddonsAmount = addonRows.reduce((sum, a) => sum + a.amount, 0);
    await db.pledgeAddon.createMany({ data: addonRows });
  }

  // Re-derive the amount breakdown to match the rows just written.
  //
  // This used to set `amount` alone. rewardAmount / addonsAmount are what
  // the balance-due calculation adds up, so a backer who dropped a $20
  // add-on and was refunded $20 kept an addonsAmount $20 too high, and
  // months later was emailed a "$20 balance due" for an order that was
  // paid in full. confirm-modify (the upgrade path) already did this; the
  // refund and no-price-change paths come through here and did not.
  const finalRewardId = rewardId === "no-reward" ? null : rewardId || null;
  const finalReward = finalRewardId
    ? await db.reward.findFirst({ where: { id: finalRewardId }, select: { amount: true } })
    : null;

  // Update the pledge
  await db.pledge.update({
    where: { id: pledgeId },
    data: {
      rewardId: finalRewardId,
      amount: newAmount,
      rewardAmount: finalReward ? Number(finalReward.amount) : 0,
      addonsAmount: newAddonsAmount,
    },
  });

  // Update project current amount (counted pledges only — see above)
  if (counted && amountDiff !== 0) {
    await db.project.update({
      where: { id: pledge.projectId },
      data: {
        currentAmount: { increment: amountDiff },
      },
    });
  }

  // Stretch goals follow the order. Swapping a physical tier for a digital one
  // has to take the milestone items back off — otherwise the creator is
  // shipping to someone who now holds a download-only pledge. Reconciling here
  // rather than at each caller because this is the one choke point every
  // modification passes through.
  try {
    await reconcileStretchGoalsForPledge(pledgeId);
  } catch (err) {
    // Never fail an applied modification over this — the cron sweep is the
    // backstop and runs within a cycle.
    pledgesLogger.error(
      { err: String(err), pledgeId },
      "Failed to reconcile stretch goals after pledge modification"
    );
  }
}

// GET - Get pledge details
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;

    const pledge = await db.pledge.findFirst({
      where: {
        id: pledgeId,
        deletedAt: null,
        userId: session.user.id,
      },
      include: {
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            status: true,
            endDate: true,
            currentAmount: true,
            goalAmount: true,
            creatorId: true,
            creator: {
              select: {
                id: true,
                name: true,
                vanityUrl: true,
              },
            },
          },
        },
        // imageUrl and description are what make this page answer "what did I
        // actually back?". Without them a backer sees a row of SKU-ish titles
        // ("DS3-05") and has to email the creator to ask which cover that is —
        // which is exactly what was happening.
        reward: {
          select: {
            id: true,
            title: true,
            amount: true,
            imageUrl: true,
            description: true,
            estimatedDelivery: true,
          },
        },
        addons: {
          include: {
            addon: {
              select: {
                id: true,
                title: true,
                amount: true,
                imageUrl: true,
                description: true,
                type: true,
              },
            },
          },
        },
        refundRequest: {
          select: { id: true, status: true, reason: true, creatorNote: true, createdAt: true, processedAt: true },
        },
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    const isFunded = Number(pledge.project.currentAmount) >= Number(pledge.project.goalAmount) || pledge.project.status === "FUNDED";
    // A campaign is "closed" if its status has been flipped OR its endDate has
    // passed (the hourly cron may not have run yet). Backers must not be able
    // to process an immediate refund once the campaign has ended — they must
    // go through the refund-request flow which requires creator approval.
    const endDatePassed = !!(pledge.project.endDate && new Date(pledge.project.endDate) < new Date());
    const campaignClosed = ["FUNDED", "FAILED", "CANCELLED"].includes(pledge.project.status) || endDatePassed;
    const campaignActive = pledge.project.status === "LIVE" && !endDatePassed;
    // A locked order is frozen: the backer can no longer edit it or cancel /
    // request a refund on it. All the action flags below are gated on this so
    // the manage-pledge UI hides those controls. Placing a new pledge is a
    // separate flow and stays available.
    const locked = pledge.orderLockStatus === "LOCKED";

    // Build project URL with vanity URL if available
    const projectUrl = pledge.project.creator.vanityUrl
      ? `/projects/${pledge.project.creator.vanityUrl}/${pledge.project.slug}`
      : `/projects/${pledge.project.slug}`;

    return NextResponse.json({
      pledge: {
        id: pledge.id,
        amount: Number(pledge.amount),
        shippingAmount: Number(pledge.shippingAmount ?? 0),
        status: pledge.status,
        createdAt: pledge.createdAt,
        backerNumber: pledge.backerNumber,
        project: {
          id: pledge.project.id,
          title: pledge.project.title,
          slug: pledge.project.slug,
          status: pledge.project.status,
          currentAmount: Number(pledge.project.currentAmount),
          goalAmount: Number(pledge.project.goalAmount),
          projectUrl,
          creatorId: pledge.project.creatorId,
          creatorName: pledge.project.creator.name,
        },
        reward: pledge.reward ? {
          id: pledge.reward.id,
          title: pledge.reward.title,
          amount: Number(pledge.reward.amount),
          imageUrl: pledge.reward.imageUrl,
          description: pledge.reward.description,
          estimatedDelivery: pledge.reward.estimatedDelivery,
        } : null,
        addons: pledge.addons.map(
          (a: {
            addon: {
              id: string;
              title: string;
              amount: number;
              imageUrl: string | null;
              description: string | null;
              type: string;
            };
            quantity: number;
          }) => ({
            id: a.addon.id,
            title: a.addon.title,
            amount: Number(a.addon.amount),
            quantity: a.quantity,
            imageUrl: a.addon.imageUrl,
            description: a.addon.description,
            // Stretch goals ride in the same join as paid add-ons, so the page
            // can label them as unlocked rather than as something the backer
            // bought — they cost nothing and were granted, not chosen.
            isStretchGoal: a.addon.type === "STRETCH_GOAL",
          })
        ),
        canCancel: !locked && ((!isFunded && pledge.status === "PENDING") || (pledge.status === "COMPLETED" && !campaignClosed)),
        canRefund: !locked && pledge.status === "COMPLETED" && !campaignClosed,
        canRequestRefund: !locked && pledge.status === "COMPLETED" && campaignClosed && !pledge.refundRequest,
        canModify: !locked && campaignActive && (pledge.status === "PENDING" || pledge.status === "COMPLETED"),
        canIncrease: !locked && campaignActive,
        // Tracking, so the backer can follow their own parcel from the page
        // they already open to check on their pledge.
        fulfillmentStatus: pledge.fulfillmentStatus,
        trackingNumber: pledge.trackingNumber,
        trackingCarrier: pledge.trackingCarrier,
        trackingUrl: pledge.trackingUrl,
        locked,
        isFunded,
        campaignClosed,
        refundRequest: pledge.refundRequest ?? null,
        // Pending modification (reward swap and/or addon changes the backer
        // saved but hasn't paid the upcharge for). Surfaced so the modify
        // form can preload the user's last intended state — otherwise it
        // re-renders with the committed (pre-change) reward and the next
        // save silently reverts the unconfirmed swap.
        pendingModification: (() => {
          const meta = pledge.metadata as { pendingModification?: { rewardId?: string | null; addons?: { id: string; quantity: number }[] } } | null;
          const pm = meta?.pendingModification;
          if (!pm) return null;
          return {
            rewardId: pm.rewardId ?? null,
            addons: pm.addons ?? [],
          };
        })(),
      },
    });
  } catch (error) {
    pledgesLogger.error({ err: formatError(error) }, "Get pledge error:");
    return NextResponse.json(
      { error: "Failed to fetch pledge" },
      { status: 500 }
    );
  }
}

// PATCH - Update pledge (increase amount or cancel)
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    const body = await req.json();
    const { action, amount } = body;

    // Get pledge with project info
    const pledge = await db.pledge.findFirst({
      where: {
        id: pledgeId,
        deletedAt: null,
        userId: session.user.id,
      },
      include: {
        reward: { select: { shippingType: true } },
        project: {
          select: {
            id: true,
            title: true,
            status: true,
            endDate: true,
            currentAmount: true,
            goalAmount: true,
            paymentProcessor: true,
            stripeAccountId: true,
            creator: {
              include: {
                stripeConfig: true,
              },
            },
          },
        },
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    const isFunded = Number(pledge.project.currentAmount) >= Number(pledge.project.goalAmount) || pledge.project.status === "FUNDED";
    const campaignEnded = !!(pledge.project.endDate && new Date(pledge.project.endDate) < new Date());
    // A campaign is "closed" for refund-gating purposes if its status has been
    // flipped OR its endDate has passed. Without the endDate check, backers can
    // exploit the hourly window between campaign end and the cron running to
    // process an immediate refund that should have required creator approval.
    const campaignClosed = ["FUNDED", "FAILED", "CANCELLED"].includes(pledge.project.status) || campaignEnded;

    // Order-lock freeze: once a backer locks their order it's final. They can
    // neither edit it (modify / increase) nor cancel or request a refund on it.
    // If they want something else they can place a brand-new pledge, which gets
    // its own backer number. This covers every mutating action on this route.
    if (pledge.orderLockStatus === "LOCKED") {
      return NextResponse.json(
        {
          error:
            "Your order is locked, so it can't be changed or refunded. If you'd like something else, you can place a new pledge.",
          locked: true,
        },
        { status: 403 }
      );
    }

    if (action === "cancel") {
      const paymentProcessor = pledge.project.paymentProcessor || "STRIPE";

      // COMPLETED pledges: for closed campaigns, create a refund request (requires creator approval)
      // For live campaigns, process the refund immediately
      if (pledge.status === "COMPLETED") {
        if (campaignClosed) {
          // Check if a refund request already exists
          const existing = await db.refundRequest.findUnique({ where: { pledgeId: pledge.id } });
          if (existing) {
            return NextResponse.json(
              { error: existing.status === "DENIED" ? "Your refund request was denied by the creator." : "A refund request has already been submitted for this pledge." },
              { status: 400 }
            );
          }

          await db.refundRequest.create({
            data: {
              pledgeId: pledge.id,
              userId: session.user.id,
              projectId: pledge.projectId,
              reason: body.reason || "Backer requested refund",
            },
          });

          return NextResponse.json({
            success: true,
            refundRequested: true,
            message: "Refund request submitted. The creator will review it and you'll be notified of their decision.",
          });
        }

        // Live campaign — process refund immediately
        if (paymentProcessor === "DIVINITYCOIN") {
          if (!pledge.divinityCoinPaymentId) {
            return NextResponse.json({ error: "DivinityCoin payment ID not found for this pledge" }, { status: 400 });
          }
          try {
            // An edited pledge is paid across several DC charges (original
            // + one per upcharge); refund every one of them, not just the
            // original intent.
            const dcResult = await refundDcPledge({
              pledge,
              amountCents: Math.round(Number(pledge.amount) * 100),
              reason: body.reason || "Cancelled by backer",
              requestedBy: "user",
              purpose: "pledge-cancel",
              description: `Refund for cancelled pledge on "${pledge.project.title}"`,
              ledgerMetadata: { userId: session.user.id, projectId: pledge.projectId, source: "pledge_cancellation" },
            });

            if (!dcResult.success) {
              if (dcResult.refundedCents > 0) {
                // Money moved for part of it. Don't leave the pledge looking
                // fully paid: shrink it by what came back and tell the
                // backer the rest needs a human.
                await db.pledge.update({
                  where: { id: pledgeId },
                  data: { amount: { decrement: dcResult.refundedCents / 100 } },
                });
                if (pledge.confirmationEmailSent) {
                  await db.project.update({
                    where: { id: pledge.projectId },
                    data: { currentAmount: { decrement: dcResult.refundedCents / 100 } },
                  });
                }
                pledgesLogger.error(
                  { pledgeId, refundedCents: dcResult.refundedCents, refunds: dcResult.refunds, err: dcResult.error },
                  "[Cancel] DivinityCoin refund only partially succeeded"
                );
                return NextResponse.json(
                  { error: `${dcResult.error}. Your pledge has been reduced by the amount refunded so far; please contact support to finish the cancellation.` },
                  { status: 502 }
                );
              }
              return NextResponse.json(
                { error: dcResult.error || "Refund failed" },
                { status: 400 }
              );
            }
          } catch (dcError) {
            pledgesLogger.error({ err: dcError instanceof Error ? dcError : String(dcError), pledgeId }, "DivinityCoin refund error:");
            return NextResponse.json(
              { error: "Failed to process refund" },
              { status: 500 }
            );
          }
        } else if (paymentProcessor === "PAYPAL") {
          // PayPal: fetch order to get capture ID, then refund
          // If pledge was authorized but not captured (AUTHORIZE intent), void the authorization instead
          try {
            if (pledge.paypalAuthorizationId && !pledge.chargedImmediately) {
              // Void the authorization (no capture happened yet)
              const ppConfig = await getPayPalConfig();
              const ppToken = await getPayPalAccessToken();
              const voidRes = await fetch(
                `${ppConfig.baseUrl}/v2/payments/authorizations/${pledge.paypalAuthorizationId}/void`,
                {
                  method: "POST",
                  headers: {
                    Authorization: `Bearer ${ppToken}`,
                    "Content-Type": "application/json",
                    "PayPal-Request-Id": `void_${pledge.id}`,
                  },
                }
              );
              if (!voidRes.ok && voidRes.status !== 422) {
                const errBody = await voidRes.text();
                pledgesLogger.error({ pledgeId: pledge.id, err: errBody }, "PayPal void failed");
                return NextResponse.json({ error: "Failed to void PayPal authorization." }, { status: 502 });
              }
            } else if (pledge.paypalOrderId) {
              // Captured order — issue a refund
              const ppConfig = await getPayPalConfig();
              const ppToken = await getPayPalAccessToken();
              const orderRes = await fetch(`${ppConfig.baseUrl}/v2/checkout/orders/${pledge.paypalOrderId}`, {
                headers: { Authorization: `Bearer ${ppToken}` },
              });
              if (!orderRes.ok) throw new Error("Failed to fetch PayPal order");
              const orderData = await orderRes.json();
              const captureId = orderData?.purchase_units?.[0]?.payments?.captures?.[0]?.id as string | undefined;
              if (!captureId) {
                return NextResponse.json({ error: "PayPal payment capture not found." }, { status: 400 });
              }
              const refundRes = await fetch(`${ppConfig.baseUrl}/v2/payments/captures/${captureId}/refund`, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${ppToken}`,
                  "Content-Type": "application/json",
                  "PayPal-Request-Id": `refund_backer_${pledge.id}`,
                },
                body: JSON.stringify({ note_to_payer: body.reason || "Refund requested by backer" }),
              });
              if (!refundRes.ok) {
                const errBody = await refundRes.text();
                pledgesLogger.error({ pledgeId: pledge.id, err: errBody }, "PayPal refund failed");
                return NextResponse.json({ error: "Failed to process PayPal refund." }, { status: 502 });
              }
            } else {
              return NextResponse.json({ error: "No PayPal payment found to refund." }, { status: 400 });
            }
          } catch (ppError) {
            pledgesLogger.error({ err: String(ppError) }, "PayPal refund/void error");
            return NextResponse.json({ error: "Failed to process refund." }, { status: 500 });
          }
        } else if (paymentProcessor === "WHOP") {
          // Whop: use SDK to refund the payment
          if (!pledge.whopPaymentId) {
            return NextResponse.json(
              { error: "Whop payment ID not found. Please contact support to request a refund." },
              { status: 400 }
            );
          }
          try {
            const whopClient = await getWhopClient();
            await whopClient.payments.refund(pledge.whopPaymentId);
          } catch (whopError) {
            pledgesLogger.error({ err: String(whopError) }, "Whop refund error");
            return NextResponse.json({ error: "Failed to process Whop refund." }, { status: 500 });
          }
        } else {
          return NextResponse.json(
            { error: "No supported refund path for this pledge's payment processor" },
            { status: 400 }
          );
        }

        // Atomic CAS from COMPLETED → REFUNDED. Without this, a
        // double-click on the Cancel button (fast retries, flaky
        // network replaying the POST, or a race with the Stripe
        // charge.refunded webhook) would both pass the earlier
        // `pledge.status === "COMPLETED"` check and both decrement
        // project stats — a double-decrement of backerCount and
        // currentAmount.
        //
        // The upstream provider refund (Stripe/PayPal/Whop/DC) has
        // already been issued at this point. Providers have their own
        // idempotency (we check Stripe for existing refunds; PayPal
        // returns the existing refund on retry; DC's API dedups), so
        // a lost CAS just means we skip the decrement — the provider
        // refund itself isn't double-applied.
        //
        const refundCas = await db.pledge.updateMany({
          where: { id: pledgeId, status: "COMPLETED", deletedAt: null },
          data: {
            status: "REFUNDED",
            lastFailureReason: body.reason || "Cancelled by backer",
          },
        });

        if (refundCas.count === 0) {
          return NextResponse.json({
            success: true,
            refunded: true,
            message: "Pledge was already refunded by a concurrent request",
            alreadyRefunded: true,
          });
        }

        // Decrement project stats (only if pledge was counted)
        if (pledge.confirmationEmailSent) {
          await db.project.update({
            where: { id: pledge.projectId },
            data: {
              backerCount: { decrement: 1 },
              currentAmount: { decrement: Number(pledge.amount) },
            },
          });
        }

        // Release reward slot so it can be claimed by another backer
        // Only if the pledge was confirmed (slot was actually claimed)
        if (pledge.confirmationEmailSent && pledge.rewardId) {
          db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`
            .catch(err => pledgesLogger.error({ err: String(err) }, "[Cancel] Failed to decrement reward quantity"));
        }

        // Send cancellation + refund notification (async, don't block response)
        notifyPledgeCancelled(pledgeId, true).catch(err =>
          pledgesLogger.error({ err: String(err) }, "[Cancel] Failed to send refund notification:")
        );

        // A cancelled or refunded pledge keeps no stretch goals: the money went
        // back, so the goods must not go out. Fire-and-forget — the cancellation
        // itself has already succeeded and must not be reported as failed.
        reconcileStretchGoalsForPledge(pledgeId).catch((err) =>
          pledgesLogger.error(
            { err: String(err), pledgeId },
            "Failed to revoke stretch goals after pledge cancellation"
          )
        );

        return NextResponse.json({
          success: true,
          refunded: true,
          message: "Pledge cancelled and refund processed",
        });
      }

      // PENDING pledges: cancel (no charge has been made)
      if (pledge.status !== "PENDING") {
        return NextResponse.json(
          { error: "Can only cancel pending or completed pledges" },
          { status: 400 }
        );
      }

      if (isFunded) {
        return NextResponse.json(
          { error: "Cannot cancel pending pledge after project is funded. Your payment is being processed." },
          { status: 400 }
        );
      }

      // Atomic CAS from PENDING → CANCELLED. Guards against
      // double-clicks and concurrent calls from multiple tabs. If
      // we lose the race the pledge was either already cancelled or
      // became COMPLETED mid-flight — either way the subsequent
      // decrement would be incorrect.
      const cancelCas = await db.pledge.updateMany({
        where: { id: pledgeId, status: "PENDING", deletedAt: null },
        data: { status: "CANCELLED" },
      });

      if (cancelCas.count === 0) {
        return NextResponse.json({
          success: true,
          refunded: false,
          message: "Pledge was already cancelled or processed by a concurrent request",
          alreadyCancelled: true,
        });
      }

      // Only decrement project stats if pledge was actually confirmed
      if (pledge.confirmationEmailSent) {
        await db.project.update({
          where: { id: pledge.projectId },
          data: {
            backerCount: { decrement: 1 },
            currentAmount: { decrement: Number(pledge.amount) },
          },
        });
      }

      // Release reward slot only if the pledge was confirmed (slot was actually claimed)
      if (pledge.confirmationEmailSent && pledge.rewardId) {
        db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`
          .catch(err => pledgesLogger.error({ err: String(err) }, "[Cancel] Failed to decrement reward quantity"));
      }
      if (pledge.confirmationEmailSent) {
        releaseAddonSlots(pledgeId)
          .catch(err => pledgesLogger.error({ err: String(err) }, "[Cancel] Failed to release add-on slots"));
      }

      // Send cancellation notification (async, don't block response)
      notifyPledgeCancelled(pledgeId, false).catch(err =>
        pledgesLogger.error({ err: String(err) }, "[Cancel] Failed to send cancellation notification:")
      );

      // A cancelled or refunded pledge keeps no stretch goals: the money went
      // back, so the goods must not go out. Fire-and-forget — the cancellation
      // itself has already succeeded and must not be reported as failed.
      reconcileStretchGoalsForPledge(pledgeId).catch((err) =>
        pledgesLogger.error(
          { err: String(err), pledgeId },
          "Failed to revoke stretch goals after pledge cancellation"
        )
      );

      return NextResponse.json({
        success: true,
        refunded: false,
        message: "Pledge cancelled successfully",
      });
    }

    if (action === "modify") {
      // Auto-supersede any abandoned prior modification. The previous behavior
      // was to 409 if pendingModification existed, forcing the user to wait for
      // a manual cleanup. In practice users abandon the Stripe form (close tab,
      // bail on card entry, network glitch) and there's no path that clears
      // the flag — so every retry hit the 409 wall. Now: if the prior PI is
      // still open we cancel it (Stripe) or let it expire on DC's side, drop
      // pendingModification, and proceed with the new attempt.
      const existingMeta = (typeof pledge.metadata === "object" && pledge.metadata !== null)
        ? pledge.metadata as Record<string, unknown>
        : {};
      if (existingMeta.pendingModification) {
        const prior = existingMeta.pendingModification as {
          paymentMethod?: string;
          paymentIntentId?: string;
        };
        // DC payment intents have no platform-level cancel action — the
        // underlying Stripe PI auto-expires after ~24h if it stays in
        // requires_payment_method. Creating a fresh DC intent below
        // supersedes it; the orphan one never charges anything.
        pledgesLogger.info(
          { pledgeId, priorIntentId: prior.paymentIntentId, paymentMethod: prior.paymentMethod },
          "[Modify] Superseding pending modification"
        );
        await db.pledge.update({
          where: { id: pledgeId },
          data: {
            metadata: Object.fromEntries(
              Object.entries(existingMeta).filter(([k]) => k !== "pendingModification")
            ),
          },
        });
        pledgesLogger.info(
          { pledgeId, supersededIntentId: prior.paymentIntentId, paymentMethod: prior.paymentMethod },
          "[Modify] Superseded abandoned pendingModification"
        );
      }

      // Can only modify while project is live and campaign hasn't ended
      if (pledge.project.status !== "LIVE" || campaignEnded) {
        return NextResponse.json(
          { error: "This campaign has ended. Pledge modifications are no longer available." },
          { status: 400 }
        );
      }

      // Allow modify for PENDING (unfunded) and COMPLETED pledges
      if (pledge.status !== "PENDING" && pledge.status !== "COMPLETED") {
        return NextResponse.json(
          { error: "Can only modify pending or completed pledges" },
          { status: 400 }
        );
      }

      const { rewardId, addonIds, addons, newAmount } = body;

      // Validate newAmount
      if (newAmount !== undefined && newAmount !== null) {
        if (typeof newAmount !== "number" || isNaN(newAmount) || newAmount <= 0) {
          return NextResponse.json({ error: "Invalid pledge amount" }, { status: 400 });
        }
      }

      // Support both new format (addons with quantities) and legacy format (addonIds)
      const addonsWithQuantity: { id: string; quantity: number }[] = addons ||
        (addonIds ? addonIds.map((id: string) => ({ id, quantity: 1 })) : []);
      const addonIdList = addonsWithQuantity.map(a => a.id);

      // Validate new reward if provided
      let newReward = null;
      if (rewardId && rewardId !== "no-reward") {
        newReward = await db.reward.findUnique({
          where: { id: rewardId },
        });

        if (!newReward || newReward.projectId !== pledge.projectId) {
          return NextResponse.json({ error: "Invalid reward" }, { status: 400 });
        }

        // Add-ons were already guarded against this below, the main reward was
        // not: a backer could switch INTO a tier the creator had ended, which
        // is the one thing ending a tier is supposed to prevent. Staying on an
        // ended reward you already hold is fine and stays allowed.
        if (newReward.isEnded && pledge.rewardId !== rewardId) {
          return NextResponse.json(
            { error: "That reward is no longer available." },
            { status: 400 }
          );
        }

        // Check availability (but allow if it's the same reward)
        if (newReward.quantityAvailable !== null &&
            newReward.quantityClaimed >= newReward.quantityAvailable &&
            pledge.rewardId !== rewardId) {
          return NextResponse.json({ error: "Reward sold out" }, { status: 400 });
        }
      }

      // Validate addons if provided (only active, non-ended addons)
      if (addonIdList.length > 0) {
        const validAddons = await db.reward.findMany({
          where: {
            id: { in: addonIdList },
            projectId: pledge.projectId,
            type: "ADDON",
            isEnded: false,
          },
        });

        if (validAddons.length !== addonIdList.length) {
          return NextResponse.json({ error: "Invalid addons" }, { status: 400 });
        }

        // Digital-reward gate: the effective main reward after this modify
        // (the swapped-in reward if changing, else the pledge's current
        // reward) determines eligibility. A digital reward (NO_SHIPPING) may
        // only carry digital add-ons; a physical reward can carry any.
        const effectiveRewardShipping = newReward
          ? newReward.shippingType
          : pledge.reward?.shippingType;
        if (
          effectiveRewardShipping === "NO_SHIPPING" &&
          validAddons.some((a) => a.shippingType !== "NO_SHIPPING")
        ) {
          return NextResponse.json(
            { error: "Physical add-ons can't be added to a digital reward. Only digital add-ons are available for this tier." },
            { status: 400 }
          );
        }
      }

      // Calculate price difference
      const oldAmount = Number(pledge.amount);

      // Server-recompute the expected new total from reward + addons + EXISTING shipping.
      // Shipping is preserved across modifications — backers can't unintentionally refund
      // shipping by switching to a no-shipping reward, and the client's newAmount is
      // informational only. Without this guard, a modify that sends newAmount=reward+addons
      // (omitting shipping) causes the refund branch below to claw back the shipping portion
      // that the creator needs for fulfillment.
      const newRewardAmount = newReward ? Number(newReward.amount) : 0;
      let newAddonsAmount = 0;
      if (addonIdList.length > 0) {
        const addonRecords = await db.reward.findMany({
          where: { id: { in: addonIdList }, type: "ADDON" },
          select: { id: true, amount: true },
        });
        const priceMap = new Map<string, number>(
          addonRecords.map((a: { id: string; amount: unknown }) => [a.id, Number(a.amount)])
        );
        newAddonsAmount = addonsWithQuantity.reduce(
          (sum, a) => sum + (priceMap.get(a.id) ?? 0) * a.quantity,
          0
        );
      }
      const preservedShipping = Number(pledge.shippingAmount || 0);
      const computedNewAmount = newRewardAmount + newAddonsAmount + preservedShipping;

      const effectiveNewAmount: number = computedNewAmount;
      const amountDiff = effectiveNewAmount - oldAmount;
      const paymentProcessor = pledge.project.paymentProcessor || "STRIPE";
      const isAlreadyCharged = pledge.status === "COMPLETED";

      // If pledge is already charged (COMPLETED) and price changed, handle payment diff
      if (isAlreadyCharged && amountDiff > 0) {
        // Price went UP - need to collect additional payment

        if (paymentProcessor === "DIVINITYCOIN") {
          // Call DC's create-payment-intent for the upcharge amount
          try {
            const dcConfig = await getDivinityCoinConfig();
            const userRecord = await db.user.findFirst({
              where: { id: session.user.id, deletedAt: null },
              select: { email: true, name: true },
            });

            const dcResponse = await fetch(`${dcConfig.baseUrl}?action=create-payment-intent`, {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${dcConfig.apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                amount: Math.round(amountDiff * 100), // difference in cents
                currency: "usd",
                platformUserId: session.user.id,
                email: userRecord?.email || "",
                name: userRecord?.name || "",
                pledgeId: pledge.id,
                projectId: pledge.projectId,
                type: "upcharge",
                originalPaymentId: pledge.divinityCoinPaymentId,
                // DC keys create-payment-intent on purchaseId. Without one,
                // a second upcharge on the same pledge collides with the
                // first (or hands back the already-paid intent), so a
                // backer could edit their order exactly once.
                purchaseId: `modify_${pledge.id}_${Date.now()}`,
              }),
            });

            const dcResult = await dcResponse.json();
            if (!dcResponse.ok || !dcResult.success) {
              pledgesLogger.error({ pledgeId: pledge.id, status: dcResponse.status, dcResult }, "[DivinityCoin Modify] Failed to create upcharge payment intent:");
              return NextResponse.json(
                { error: dcResult.error || "Failed to initialize upcharge payment" },
                { status: 502 }
              );
            }

            // Store pending modification in metadata (DON'T apply changes yet - wait for payment)
            const currentMetadata = (typeof pledge.metadata === "object" && pledge.metadata !== null)
              ? pledge.metadata as Record<string, unknown>
              : {};

            await db.pledge.update({
              where: { id: pledgeId },
              data: {
                metadata: {
                  ...currentMetadata,
                  pendingModification: {
                    paymentMethod: "DIVINITYCOIN",
                    paymentIntentId: dcResult.paymentIntentId,
                    rewardId: rewardId || null,
                    addons: addonsWithQuantity,
                    // Server-computed total, NEVER the request body's
                    // newAmount — confirm-modify writes this straight
                    // into pledge.amount, which later drives refunds and
                    // settlement sums. A crafted request paying a $1
                    // upcharge must not be able to set pledge.amount.
                    newAmount: effectiveNewAmount,
                    oldAmount,
                    amountDiff,
                    createdAt: new Date().toISOString(),
                  },
                },
              },
            });

            return NextResponse.json({
              success: true,
              requiresPayment: true,
              clientSecret: dcResult.clientSecret,
              publishableKey: dcResult.publishableKey,
              message: `Additional $${amountDiff.toFixed(2)} payment required`,
              newAmount: effectiveNewAmount,
            });
          } catch (dcError) {
            pledgesLogger.error({ err: String(dcError) }, "[DivinityCoin Modify] API error:");
            return NextResponse.json(
              { error: "Failed to connect to payment processor" },
              { status: 500 }
            );
          }
        }

        // Whop modify upcharge: create a Whop checkout for the
        // amountDiff and stash the pendingModification on the pledge.
        // Client uses the Whop embed; on success confirm-modify
        // verifies via Whop's API and applies the modification.
        if (paymentProcessor === "WHOP") {
          try {
            const { createWhopUpcharge } = await import("@/lib/payments/whop/upcharge");
            const { sessionId, planId, environment } = await createWhopUpcharge({
              pledgeId: pledge.id,
              projectId: pledge.projectId,
              userId: session.user.id,
              amount: amountDiff,
              description: "Pledge modification upcharge",
            });

            const currentMetadata = (typeof pledge.metadata === "object" && pledge.metadata !== null)
              ? pledge.metadata as Record<string, unknown>
              : {};

            await db.pledge.update({
              where: { id: pledgeId },
              data: {
                metadata: {
                  ...currentMetadata,
                  pendingModification: {
                    paymentMethod: "WHOP",
                    paymentIntentId: sessionId,
                    rewardId: rewardId || null,
                    addons: addonsWithQuantity,
                    // Server-computed total, NEVER the request body's
                    // newAmount — confirm-modify writes this straight
                    // into pledge.amount, which later drives refunds and
                    // settlement sums. A crafted request paying a $1
                    // upcharge must not be able to set pledge.amount.
                    newAmount: effectiveNewAmount,
                    oldAmount,
                    amountDiff,
                    createdAt: new Date().toISOString(),
                  },
                },
              },
            });

            return NextResponse.json({
              success: true,
              requiresPayment: true,
              paymentMethod: "WHOP",
              sessionId,
              planId,
              environment,
              message: `Additional $${amountDiff.toFixed(2)} payment required`,
              newAmount: effectiveNewAmount,
            });
          } catch (whopErr) {
            pledgesLogger.error({ err: String(whopErr) }, "[Whop Modify] API error:");
            return NextResponse.json(
              { error: "Failed to create Whop checkout" },
              { status: 502 }
            );
          }
        }

        return NextResponse.json(
          { error: "Pledge upcharges are not supported for this pledge's payment processor." },
          { status: 400 }
        );
      }

      if (isAlreadyCharged && amountDiff < 0) {
        // Price went DOWN - issue a refund for the difference
        const refundAmount = Math.abs(amountDiff);

        if (paymentProcessor === "DIVINITYCOIN") {
          if (!pledge.divinityCoinPaymentId) {
            return NextResponse.json({ error: "DivinityCoin payment ID not found for this pledge" }, { status: 400 });
          }
          try {
            // The decrease comes out of whichever DC charges still hold
            // money, newest upcharge first. Refunding only the original
            // intent broke the moment a backer had edited their order a
            // couple of times: the original no longer held enough, DC
            // rejected it, and the backer could not change their order
            // again. The helper also writes the ledger rows.
            const dcResult = await refundDcPledge({
              pledge,
              amountCents: Math.round(refundAmount * 100),
              reason: "Pledge modification - price decreased",
              requestedBy: "user",
              purpose: "pledge-decrease",
              description: `Partial refund ($${refundAmount.toFixed(2)}) from pledge modification on "${pledge.project.title}"`,
              ledgerMetadata: {
                userId: session.user.id,
                projectId: pledge.projectId,
                oldAmount,
                newAmount: effectiveNewAmount,
                source: "pledge_modification",
              },
              excludeBalanceCharges: true,
            });

            if (!dcResult.success) {
              if (dcResult.refundedCents > 0) {
                // Part of the money came back but the order change can't
                // be applied as asked. Reflect what was refunded on the
                // pledge total and hand the rest to support.
                await db.pledge.update({
                  where: { id: pledgeId },
                  data: { amount: { decrement: dcResult.refundedCents / 100 } },
                });
                if (pledge.confirmationEmailSent) {
                  await db.project.update({
                    where: { id: pledge.projectId },
                    data: { currentAmount: { decrement: dcResult.refundedCents / 100 } },
                  });
                }
                pledgesLogger.error(
                  { pledgeId, refundedCents: dcResult.refundedCents, refunds: dcResult.refunds, err: dcResult.error },
                  "[Modify] DivinityCoin refund only partially succeeded"
                );
                return NextResponse.json(
                  { error: `${dcResult.error}. Your order was not changed; please contact support to finish this change.` },
                  { status: 502 }
                );
              }
              return NextResponse.json(
                { error: dcResult.error || "Refund failed" },
                { status: 400 }
              );
            }
          } catch (dcError) {
            pledgesLogger.error({ err: dcError instanceof Error ? dcError : String(dcError), pledgeId }, "DivinityCoin partial refund error:");
            return NextResponse.json(
              { error: "Failed to process refund" },
              { status: 500 }
            );
          }
        } else {
          return NextResponse.json(
            { error: "No supported refund path for this pledge's payment processor" },
            { status: 400 }
          );
        }

        // Apply the modification changes (addons, rewards, amounts)
        await applyModificationChanges(pledgeId, pledge, rewardId, addonsWithQuantity, addonIdList, effectiveNewAmount, amountDiff);

        // Send refund notification
        notifyPledgeModified(pledgeId, oldAmount, effectiveNewAmount, "refund").catch(err =>
          pledgesLogger.error({ err: String(err) }, "[Modify] Failed to send refund notification:")
        );

        return NextResponse.json({
          success: true,
          requiresPayment: false,
          refundAmount,
          message: `Pledge updated. $${refundAmount.toFixed(2)} has been refunded.`,
          newAmount: effectiveNewAmount,
        });
      }

      // No price change, or PENDING pledge (not yet charged) - just update directly
      await applyModificationChanges(pledgeId, pledge, rewardId, addonsWithQuantity, addonIdList, effectiveNewAmount, amountDiff);

      // Send modification notification
      notifyPledgeModified(pledgeId, oldAmount, effectiveNewAmount, "no_change").catch(err =>
        pledgesLogger.error({ err: String(err) }, "[Modify] Failed to send modification notification:")
      );

      return NextResponse.json({
        success: true,
        requiresPayment: false,
        message: "Pledge modified successfully",
        newAmount: effectiveNewAmount,
      });
    }

    if (action === "increase") {
      // Can only increase pledge amount while project is live and campaign hasn't ended
      if (pledge.project.status !== "LIVE" || campaignEnded) {
        return NextResponse.json(
          { error: "This campaign has ended. Pledge increases are no longer available." },
          { status: 400 }
        );
      }

      const additionalAmount = typeof amount === "number" ? amount : parseFloat(amount);
      if (!additionalAmount || isNaN(additionalAmount) || additionalAmount <= 0) {
        return NextResponse.json(
          { error: "Additional amount must be a positive number" },
          { status: 400 }
        );
      }
      const newTotal = Number(pledge.amount) + additionalAmount;
      const isCharged = pledge.status === "COMPLETED";

      // A charged pledge can't just have its amount edited — the extra has to
      // be collected. This used to return an error pointing at "Change Reward
      // or Add-ons", but that flow requires picking a reward or add-on, so a
      // backer who only wanted to give more had nowhere to go. Hand the client
      // the top-up route instead; /add-items now accepts an amount with no
      // add-ons and runs it through the normal payment flow.
      if (isCharged) {
        return NextResponse.json({
          success: false,
          requiresPayment: true,
          topUpUrl: `/api/pledges/${pledgeId}/add-items`,
          amount: additionalAmount,
          message: "Additional support requires a payment step.",
        });
      }

      // Not yet charged (PENDING) - just update the pledge amount
      await db.pledge.update({
        where: { id: pledgeId },
        data: { amount: newTotal },
      });

      // Only update project current amount if pledge was already confirmed
      // (unconfirmed pledges will have their full new amount counted at confirmation)
      if (pledge.confirmationEmailSent) {
        await db.project.update({
          where: { id: pledge.projectId },
          data: {
            currentAmount: { increment: additionalAmount },
          },
        });
      }

      return NextResponse.json({
        success: true,
        message: `Pledge increased to $${newTotal.toFixed(2)}`,
        newTotal,
        charged: false,
      });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (error) {
    pledgesLogger.error({ err: formatError(error) }, "Update pledge error:");
    return NextResponse.json(
      { error: "Failed to update pledge" },
      { status: 500 }
    );
  }
}

// DELETE - Cancel pledge (alias for PATCH cancel)
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;

    // Get pledge with project info
    const pledge = await db.pledge.findFirst({
      where: {
        id: pledgeId,
        deletedAt: null,
        userId: session.user.id,
      },
      include: {
        project: {
          select: {
            currentAmount: true,
            goalAmount: true,
            status: true,
          },
        },
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    // A locked order is final — no cancellation.
    if (pledge.orderLockStatus === "LOCKED") {
      return NextResponse.json(
        { error: "Your order is locked and can no longer be cancelled." },
        { status: 403 }
      );
    }

    const isFunded = Number(pledge.project.currentAmount) >= Number(pledge.project.goalAmount) || pledge.project.status === "FUNDED";

    if (isFunded) {
      return NextResponse.json(
        { error: "Cannot cancel pledge after project is funded" },
        { status: 400 }
      );
    }

    if (pledge.status !== "PENDING") {
      return NextResponse.json(
        { error: "Can only cancel pending pledges" },
        { status: 400 }
      );
    }

    // Atomic CAS from PENDING → CANCELLED (same guard as the PATCH
    // branch above at ~line 515). Prevents double-click / race
    // double-decrements of project stats.
    const cancelCas = await db.pledge.updateMany({
      where: { id: pledgeId, status: "PENDING", deletedAt: null },
      data: { status: "CANCELLED" },
    });

    if (cancelCas.count === 0) {
      return NextResponse.json({
        success: true,
        message: "Pledge was already cancelled or processed by a concurrent request",
        alreadyCancelled: true,
      });
    }

    // Only decrement project stats if pledge was actually confirmed
    // (stats are only incremented when confirmationEmailSent = true)
    // This prevents negative values from incomplete checkouts being cancelled
    if (pledge.confirmationEmailSent) {
      await db.project.update({
        where: { id: pledge.projectId },
        data: {
          backerCount: { decrement: 1 },
          currentAmount: { decrement: Number(pledge.amount) },
        },
      });
      // Release the reward + add-on slots — the PATCH cancel did this, the
      // DELETE twin didn't, so cancellations through DELETE left limited
      // rewards "sold out".
      if (pledge.rewardId) {
        await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`;
      }
      await releaseAddonSlots(pledgeId);
    }

    return NextResponse.json({
      success: true,
      message: "Pledge cancelled successfully",
    });
  } catch (error) {
    pledgesLogger.error({ err: formatError(error) }, "Cancel pledge error:");
    return NextResponse.json(
      { error: "Failed to cancel pledge" },
      { status: 500 }
    );
  }
}
