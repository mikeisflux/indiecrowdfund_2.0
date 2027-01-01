import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { unwindCountedPledge } from "@/lib/payments/unwind-counted-pledge";
import { applyChargeback, findPledgeForDispute } from "@/lib/payments/chargebacks";
import { getWhopConfig, verifyWhopWebhookSignature } from "@/lib/payments/whop";
import { claimRewardSlot, claimAddonSlots, assignBackerNumber } from "@/lib/payments/rewards";
import { notifyPledgeReceived, notifyProjectFunded } from "@/lib/notifications";
import { logger } from "@/lib/logger";
import { confirmBalancePayment } from "@/lib/indiekit/balance-confirm";
import { getIndiekitSettings } from "@/lib/indiekit-settings";
import { savedCardFromSetupIntent } from "@/lib/payments/whop/saved-cards";
import { commitWhopPledge } from "@/lib/payments/whop/commit-pledge";
import { completeWhopSavedPledge, recordWhopChargeDecline, applyWhopCardUpdate } from "@/lib/payments/whop/charge-pledge";

const whopWebhookLogger = logger.child({ module: "whop-webhook" });

/**
 * Does this Whop refund mean the whole pledge was refunded? Yes only when
 * it fully refunds the pledge's own checkout payment. When the payload
 * lacks the detail to tell (older event shapes), fall back to the previous
 * behavior for Whop pledges and treat it as a full refund.
 */
function isFullPledgeRefund(input: {
  pledge: { amount: unknown; whopPaymentId: string | null; paymentProcessor: string };
  refundAmount: number | null;
  paymentId: string | null;
  paymentTotal: number | null;
  isUpcharge: boolean;
}): boolean {
  const { pledge } = input;
  // A pledge placed on another processor is never refunded by a Whop refund.
  if (pledge.paymentProcessor !== "WHOP") return false;
  if (input.isUpcharge) return false;
  if (input.paymentId && pledge.whopPaymentId && input.paymentId !== pledge.whopPaymentId) return false;
  if (input.refundAmount === null) return true;
  const basis = input.paymentTotal ?? Number(pledge.amount);
  return input.refundAmount >= basis - 0.005;
}

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const rawBody = await req.text();

  // Verify webhook signature — require secret to be configured; reject if missing
  try {
    const config = await getWhopConfig();
    if (!config.webhookSecret) {
      whopWebhookLogger.error("Whop webhook secret not configured — rejecting unauthenticated webhook");
      return NextResponse.json({ error: "Webhook secret not configured" }, { status: 500 });
    }
    const signature = req.headers.get("whop-signature") || req.headers.get("x-whop-signature");
    const isValid = await verifyWhopWebhookSignature(rawBody, signature, config.webhookSecret);
    if (!isValid) {
      whopWebhookLogger.warn("Whop webhook signature verification failed");
      return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
    }
  } catch (configErr) {
    whopWebhookLogger.error({ err: String(configErr) }, "Failed to load Whop config for webhook");
    return NextResponse.json({ error: "Config error" }, { status: 500 });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let event: { type: string; data: Record<string, any>; id?: string };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const eventType = event.type;
  const eventId = event.id;

  whopWebhookLogger.info({ eventType, eventId }, "Whop webhook received");

  // Idempotency check. Read-only here — the processed marker is written
  // AFTER the handler succeeds (see the end of the try). Writing it first
  // meant one transient failure permanently dropped a money event: the
  // 500 made Whop retry, the retry hit the marker and no-oped, and the
  // pledge stayed PENDING while the money sat at Whop. The CAS guards
  // inside each case keep genuine double-processing harmless.
  if (eventId) {
    const existing = await db.processedWebhookEvent.findFirst({
      where: { eventId, source: "whop" },
    });
    if (existing) {
      whopWebhookLogger.info({ eventId }, "Whop webhook already processed, skipping");
      return NextResponse.json({ received: true });
    }
  }

  try {
    switch (eventType) {
      case "payment.succeeded":
      case "payment_succeeded": {
        // Whop's webhook dashboard uses UNDERSCORE event names
        // (payment_succeeded). Our handler used DOT names (payment.succeeded)
        // which silently never matched -- every Whop payment hit the
        // default branch, our handler logged "Unhandled" and did nothing,
        // and the pledge stayed PENDING forever. Found Jun 15 when a
        // backer paid via Cash App, money landed at Whop, our DB stayed
        // PENDING, and he opened a refund case. Accept both forms so a
        // future Whop SDK rename can't break this again.
        const data = event.data;
        // Whop passes metadata on the checkout config — find pledge by whopCheckoutId
        const checkoutConfigId = data?.checkout_configuration_id as string | undefined;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const pledgeId = metadata?.pledgeId;

        if (!pledgeId) {
          whopWebhookLogger.warn({ data }, "payment.succeeded missing pledgeId in metadata");
          break;
        }

        const pledge = await db.pledge.findFirst({
          where: { id: pledgeId , deletedAt: null },
          select: {
            id: true,
            status: true,
            confirmationEmailSent: true,
            projectId: true,
            amount: true,
            rewardId: true,
            metadata: true,
            project: {
              select: {
                creatorId: true,
                goalAmount: true,
                currentAmount: true,
              },
            },
            addons: {
              select: { addonId: true, quantity: true },
            },
          },
        });

        if (!pledge) break;

        // The off-session charge of an All-or-Nothing pledge's saved card.
        // The pledge was counted when the card was saved, so none of the
        // new-pledge bookkeeping below applies: just complete it. The cron
        // usually has already; this covers a charge that settled later or
        // whose answer the cron never received.
        if (metadata?.type === "pledge_charge") {
          const paymentId = data?.id as string | undefined;
          if (paymentId) {
            const done = await completeWhopSavedPledge(pledgeId, paymentId, "whop-webhook");
            whopWebhookLogger.info({ pledgeId, paymentId, completed: done }, "Whop saved-card charge succeeded");
          }
          break;
        }

        // An upcharge (add-ons, an upgrade, a balance or shipping payment)
        // is extra money on an order that already exists. It is NOT the
        // order's checkout payment, so it must not be stamped as
        // whopPaymentId or run the new-pledge completion below. That
        // matters most on a Divinity Payments pledge, which has no Whop
        // checkout payment at all. The browser's confirm step applies the
        // items and records the payment; a balance is also confirmed here,
        // so a backer who closes the tab after paying is still credited.
        if (metadata?.type === "upcharge") {
          const pledgeMeta = (pledge.metadata as Record<string, unknown> | null) || {};
          if (checkoutConfigId && pledgeMeta.balanceWhopCheckoutId === checkoutConfigId) {
            const r = await confirmBalancePayment({ pledgeId, source: "whop-webhook" });
            whopWebhookLogger.info({ pledgeId, status: r.status }, "Whop balance payment webhook");
          } else {
            whopWebhookLogger.info({ pledgeId, checkoutConfigId }, "Whop upcharge payment received");
          }
          break;
        }

        // Always stamp the Whop checkout config ID + payment ID,
        // EVEN if the pledge is already COMPLETED. The /api/whop/
        // confirm/[pledgeId] route (fired by the browser when the
        // user lands on Whop's success URL) frequently marks the
        // pledge COMPLETED before this webhook arrives, and the
        // previous "break" on COMPLETED meant whopPaymentId never
        // got written for any browser-confirmed pledge -- breaking
        // refund / dispute / reconciliation lookups that key on it.
        // Use updateMany with a guard so we only set the field when
        // it's currently NULL (don't overwrite a different payment
        // id, e.g. if a partial-refund webhook reuses payment.id).
        const whopPaymentId = data?.id as string | undefined;
        if (checkoutConfigId) {
          await db.pledge.updateMany({
            where: { id: pledgeId, whopCheckoutId: null },
            data: { whopCheckoutId: checkoutConfigId },
          });
        }
        if (whopPaymentId) {
          await db.pledge.updateMany({
            where: { id: pledgeId, whopPaymentId: null },
            data: { whopPaymentId },
          });
        }

        // Now short-circuit the rest of the side-effects (project
        // amount increment, reward slot claim, confirmation email,
        // backer notification) if the pledge was already marked
        // COMPLETED by the browser confirm path. Those operations
        // are idempotent-by-design through the confirmationEmailSent
        // guard below, but bailing out here is cheaper and matches
        // pre-fix behavior for the already-confirmed case.
        if (pledge.status === "COMPLETED") break;

        // Atomically mark as confirmed
        const result = await db.pledge.updateMany({
          where: { id: pledgeId, confirmationEmailSent: false },
          data: { status: "COMPLETED", confirmationEmailSent: true },
        });

        if (result.count === 0) break;

        const updatedProject = await db.project.update({
          where: { id: pledge.projectId },
          data: {
            currentAmount: { increment: Number(pledge.amount) },
            backerCount: { increment: 1 },
          },
        });

        if (pledge.rewardId) {
          await claimRewardSlot(pledge.rewardId).catch(err =>
            whopWebhookLogger.error({ err: String(err) }, "claimRewardSlot failed")
          );
        }

        if (pledge.addons?.length) {
          await claimAddonSlots(
            pledge.addons.map((a: { addonId: string; quantity: number }) => ({ id: a.addonId, quantity: a.quantity }))
          ).catch(err =>
            whopWebhookLogger.error({ err: String(err) }, "claimAddonSlots failed")
          );
        }

        await assignBackerNumber(pledge.projectId, pledge.id).catch(err =>
          whopWebhookLogger.error({ err: String(err) }, "assignBackerNumber failed")
        );

        await notifyPledgeReceived(pledge.projectId, pledge.project.creatorId, "A backer", Number(pledge.amount)).catch(
          err => whopWebhookLogger.error({ err: String(err) }, "notifyPledgeReceived failed")
        );

        const projectIsFunded = Number(updatedProject.currentAmount) >= Number(updatedProject.goalAmount);
        const justReachedGoal =
          projectIsFunded &&
          Number(updatedProject.currentAmount) - Number(pledge.amount) < Number(updatedProject.goalAmount);

        if (justReachedGoal) {
          await notifyProjectFunded(pledge.projectId).catch(err =>
            whopWebhookLogger.error({ err: String(err) }, "notifyProjectFunded failed")
          );
        }

        whopWebhookLogger.info({ pledgeId }, "Whop payment succeeded — pledge confirmed");
        break;
      }

      case "payment.failed":
      case "payment_failed": {
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const pledgeId = metadata?.pledgeId;

        if (!pledgeId) break;
        // A declined add-on or balance payment leaves the order as it was.
        if (metadata?.type === "upcharge") {
          whopWebhookLogger.info({ pledgeId }, "Whop upcharge payment failed; pledge unchanged");
          break;
        }

        // A declined saved-card charge is not the end of the pledge: the
        // cron retries it on a backoff. The cron records the declines it
        // is told about directly; act here only for a charge Whop had
        // accepted as pending (the pledge still holds that payment id and
        // the claim), so one decline is never counted twice.
        if (metadata?.type === "pledge_charge") {
          const paymentId = data?.id as string | undefined;
          const held = await db.pledge.findFirst({
            where: { id: pledgeId, deletedAt: null },
            select: { status: true, chargedImmediately: true, whopPaymentId: true, projectId: true },
          });
          if (held && paymentId && held.status === "PENDING" && held.chargedImmediately && held.whopPaymentId === paymentId) {
            const autoRetry = (await getIndiekitSettings(held.projectId)).payments.autoRetry;
            const reason = (data?.failure_message as string | undefined) || "Card charge failed";
            const r = await recordWhopChargeDecline(pledgeId, reason, { autoRetry });
            whopWebhookLogger.info({ pledgeId, paymentId, terminal: r.terminal }, "Whop saved-card charge failed");
          } else {
            whopWebhookLogger.info({ pledgeId, paymentId }, "Whop saved-card charge failure already recorded");
          }
          break;
        }

        const failedPledge = await db.pledge.findFirst({
          where: { id: pledgeId, deletedAt: null },
          select: { id: true, projectId: true, amount: true, rewardId: true, confirmationEmailSent: true },
        });
        const failCas = await db.pledge.updateMany({
          where: { id: pledgeId, status: "PENDING" },
          data: { status: "FAILED", lastFailureReason: "Whop payment failed" },
        });
        // A counted pledge going terminal comes back out of the totals,
        // same as every cancel path.
        if (failCas.count > 0 && failedPledge) {
          await unwindCountedPledge(failedPledge);
        }

        whopWebhookLogger.info({ pledgeId }, "Whop payment failed — pledge marked failed");
        break;
      }

      case "payment.pending":
      case "payment_pending": {
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const pledgeId = metadata?.pledgeId;

        whopWebhookLogger.info({ pledgeId }, "Whop payment pending");
        break;
      }

      case "payment_created": {
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const pledgeId = metadata?.pledgeId;
        whopWebhookLogger.info({ pledgeId }, "Whop payment created");
        break;
      }

      case "refund_created":
      case "refund_updated": {
        const data = event.data;
        // The refund carries the payment it was issued against; the pledge
        // id lives on that payment's metadata (older payloads put it on the
        // refund itself).
        const refundPayment = (data?.payment as { id?: string; total?: number | null; metadata?: Record<string, string> | null } | null | undefined) ?? null;
        const metadata = (data?.metadata as Record<string, string> | undefined) ?? refundPayment?.metadata ?? undefined;
        const pledgeId = metadata?.pledgeId;

        if (!pledgeId) break;

        if (eventType === "refund_created") {
          // Load pledge details BEFORE the CAS — this is informational.
          // The CAS below is what actually guards against double-processing.
          const refundedPledge = await db.pledge.findFirst({
            where: { id: pledgeId, status: "COMPLETED", deletedAt: null },
            select: { id: true, projectId: true, amount: true, rewardId: true, confirmationEmailSent: true, whopPaymentId: true, paymentProcessor: true },
          });

          // Only a FULL refund of the order's own checkout payment refunds
          // the pledge. This used to mark the pledge REFUNDED on any refund
          // event, which is wrong for a partial refund (an order decrease)
          // and for a refund of one add-on or shipping payment: the backer
          // still has an order, and the app already adjusted its total when
          // it issued the refund.
          if (refundedPledge && !isFullPledgeRefund({
            pledge: refundedPledge,
            refundAmount: typeof data?.amount === "number" ? data.amount : null,
            paymentId: refundPayment?.id ?? null,
            paymentTotal: typeof refundPayment?.total === "number" ? refundPayment.total : null,
            isUpcharge: metadata?.type === "upcharge",
          })) {
            whopWebhookLogger.info(
              { pledgeId, refundAmount: data?.amount, paymentId: refundPayment?.id },
              "Whop refund is partial or for an add-on payment; pledge status unchanged"
            );
            break;
          }

          if (refundedPledge) {
            // Atomic compare-and-swap on status. Whop webhooks can be
            // retried on any 5xx response, so two concurrent refund_created
            // events for the same pledge could both pass the findFirst,
            // both update status to REFUNDED, and both decrement stats +
            // reward quantityClaimed — double-counting the refund.
            const refundCas = await db.pledge.updateMany({
              where: {
                id: refundedPledge.id,
                status: "COMPLETED",
                deletedAt: null,
              },
              data: { status: "REFUNDED" },
            });

            if (refundCas.count === 0) {
              whopWebhookLogger.info(
                { pledgeId },
                "Whop refund: lost CAS (already REFUNDED by concurrent webhook), skipping side effects"
              );
              break;
            }

            if (refundedPledge.confirmationEmailSent) {
              await db.project.update({
                where: { id: refundedPledge.projectId },
                data: {
                  backerCount: { decrement: 1 },
                  currentAmount: { decrement: Number(refundedPledge.amount) },
                },
              });
            }

            if (refundedPledge.rewardId) {
              await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${refundedPledge.rewardId}`;
            }
          }

          whopWebhookLogger.info({ pledgeId }, "Whop refund created — pledge marked refunded, stats updated");
        } else {
          whopWebhookLogger.info({ pledgeId, eventType }, "Whop refund updated");
        }
        break;
      }

      case "dispute_created": {
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        // Logged and dropped before this: the pledge stayed COMPLETED, kept
        // its reward slot and kept appearing in fulfillment queues while the
        // money was being clawed back.
        const resolvedPledgeId = await findPledgeForDispute({
          pledgeId: metadata?.pledgeId,
          paymentId: (data?.payment_id as string) || (data?.id as string),
        });
        if (!resolvedPledgeId) {
          whopWebhookLogger.warn(
            { eventType, metadata },
            "Whop dispute created but no pledge matched"
          );
          break;
        }
        const result = await applyChargeback({
          pledgeId: resolvedPledgeId,
          processor: "Whop",
          disputeId: data?.id as string | undefined,
          reason: data?.reason as string | undefined,
        });
        whopWebhookLogger.warn(
          { eventType, ...result },
          "Whop dispute created"
        );
        break;
      }

      case "dispute_updated": {
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const pledgeId = metadata?.pledgeId;
        whopWebhookLogger.warn({ pledgeId, eventType }, "Whop dispute updated");
        break;
      }

      case "dispute_alert_created": {
        whopWebhookLogger.warn({ eventType }, "Whop dispute alert created");
        break;
      }

      case "invoice_paid": {
        whopWebhookLogger.info({ eventType }, "Whop invoice paid");
        break;
      }

      case "invoice_created":
      case "invoice_marked_uncollectible":
      case "invoice_past_due":
      case "invoice_voided": {
        whopWebhookLogger.info({ eventType }, `Whop invoice event: ${eventType}`);
        break;
      }

      case "membership_activated":
      case "membership_deactivated":
      case "membership_cancel_at_period_end_changed": {
        whopWebhookLogger.info({ eventType }, `Whop membership event: ${eventType}`);
        break;
      }

      case "withdrawal_created":
      case "withdrawal_updated": {
        whopWebhookLogger.info({ eventType }, `Whop withdrawal event: ${eventType}`);
        break;
      }

      case "payout_method_created": {
        whopWebhookLogger.info({ eventType }, "Whop payout method created");
        break;
      }

      case "payout_account_status_updated": {
        whopWebhookLogger.info({ eventType }, "Whop payout account status updated");
        break;
      }

      case "verification_succeeded": {
        whopWebhookLogger.info({ eventType }, "Whop identity verification succeeded");
        break;
      }

      case "setup_intent.succeeded":
      case "setup_intent_succeeded": {
        // A card was saved. For an All-or-Nothing pledge this is the
        // commit: the browser normally does it on return, and this covers
        // a backer who closed the tab after saving the card.
        const data = event.data;
        const metadata = data?.metadata as Record<string, string> | undefined;
        const checkoutId = (data?.checkout_configuration as { id?: string } | null | undefined)?.id;
        const card = savedCardFromSetupIntent(data as Parameters<typeof savedCardFromSetupIntent>[0]);
        if (!card) {
          whopWebhookLogger.warn({ eventType, setupIntentId: data?.id }, "Whop setup intent succeeded without a usable card");
          break;
        }
        // Find the pledge by the checkout it was opened for; fall back to
        // the metadata the checkout was created with.
        const setupPledge =
          (checkoutId
            ? await db.pledge.findFirst({
                where: { whopCheckoutId: checkoutId, deletedAt: null },
                select: { id: true, status: true, paymentProcessor: true, chargedImmediately: true, whopCheckoutId: true },
              })
            : null) ??
          (metadata?.pledgeId && (metadata.type === "pledge_setup" || metadata.type === "pledge_card_update")
            ? await db.pledge.findFirst({
                where: { id: metadata.pledgeId, deletedAt: null },
                select: { id: true, status: true, paymentProcessor: true, chargedImmediately: true, whopCheckoutId: true },
              })
            : null);
        if (!setupPledge) {
          whopWebhookLogger.info({ checkoutId, setupIntentId: card.setupIntentId }, "Whop setup intent is not for a pledge");
          break;
        }
        if (metadata?.type === "pledge_card_update") {
          const r = await applyWhopCardUpdate({ pledgeId: setupPledge.id, card, source: "whop-webhook" });
          whopWebhookLogger.info({ pledgeId: setupPledge.id, ...r }, "Whop replacement card webhook");
          break;
        }
        if (
          setupPledge.status !== "PENDING" ||
          setupPledge.paymentProcessor !== "WHOP" ||
          setupPledge.chargedImmediately ||
          (checkoutId && setupPledge.whopCheckoutId && setupPledge.whopCheckoutId !== checkoutId)
        ) {
          whopWebhookLogger.info({ pledgeId: setupPledge.id, status: setupPledge.status }, "Whop setup intent ignored: pledge is not waiting for a card");
          break;
        }
        const commit = await commitWhopPledge({ pledgeId: setupPledge.id, card, source: "whop-webhook" });
        whopWebhookLogger.info(
          { pledgeId: setupPledge.id, ok: commit.ok, alreadyCommitted: commit.ok ? commit.alreadyCommitted : undefined },
          "Whop saved-card pledge webhook commit"
        );
        break;
      }

      case "setup_intent.requires_action":
      case "setup_intent.canceled":
      case "setup_intent_requires_action":
      case "setup_intent_canceled": {
        whopWebhookLogger.info({ eventType }, `Whop setup intent event: ${eventType}`);
        break;
      }

      case "entry_created":
      case "entry_approved":
      case "entry_denied":
      case "entry_deleted": {
        whopWebhookLogger.info({ eventType }, `Whop entry event: ${eventType}`);
        break;
      }

      case "course_lesson_interaction_completed": {
        whopWebhookLogger.info({ eventType }, "Whop course lesson interaction completed");
        break;
      }

      case "resolution_center_case_created":
      case "resolution_center_case_updated":
      case "resolution_center_case_decided": {
        whopWebhookLogger.warn({ eventType }, `Whop resolution center event: ${eventType}`);
        break;
      }

      default:
        whopWebhookLogger.info({ eventType }, "Unhandled Whop webhook event type");
    }

    // Handler succeeded — NOW record the event as processed. A concurrent
    // duplicate delivery that raced past the read-check above lands here
    // too; the unique work inside is CAS-guarded, and a second marker
    // insert is deduped by the catch below.
    if (eventId) {
      await db.processedWebhookEvent
        .create({ data: { eventId, eventType, source: "whop" } })
        .catch(() => {});
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    whopWebhookLogger.error({ err: String(err), eventType }, "Error processing Whop webhook");
    // No processed marker was written, so Whop's retry re-runs the handler.
    return NextResponse.json({ error: "Webhook processing error" }, { status: 500 });
  }
}
