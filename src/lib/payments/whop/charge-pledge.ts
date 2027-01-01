import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { unwindCountedPledge } from "@/lib/payments/unwind-counted-pledge";
import { sendPledgeChargeFailedEmail } from "@/lib/notifications/email-templates";
import {
  MAX_DC_RETRIES,
  nextAttemptKey,
  readDcChargeState,
  withDcChargeState,
} from "@/lib/payments/divinitycoin/charge-attempts";
import { getWhopClient, getWhopConfig } from "./config";
import { chargeWhopSavedCard, type WhopSavedCard } from "./saved-cards";

const log = logger.child({ module: "whop-charge-pledge" });

/**
 * Charging an All-or-Nothing pledge's saved Whop card.
 *
 * One place owns the whole attempt (claim, charge, and what is written for
 * each outcome) so the funded-campaign cron, Order Lock and the payment
 * webhook cannot disagree about it.
 *
 * Double-charge protection. Whop's SDK sends no idempotency key, so a
 * timeout cannot simply be retried. Instead:
 *   - `chargedImmediately` is the claim. Only the worker that flips it
 *     false -> true may charge.
 *   - Every charge carries `metadata.pledgeId` and the attempt label.
 *   - An attempt that ended without an answer marks the pledge
 *     `uncertainSince`. The next attempt first looks the pledge's payments
 *     up at Whop and adopts what it finds instead of charging again.
 *   - The payment webhook completes the pledge from the same metadata if
 *     the answer arrives that way.
 */

/** Hours to wait after the 1st, 2nd, ... decline. Same ladder as Divinity Payments. */
export const WHOP_RETRY_BACKOFF_HOURS = [1, 6, 24, 72, 168];

export type WhopPledgeChargeOutcome =
  | { outcome: "paid"; paymentId: string }
  | { outcome: "pending"; paymentId: string }
  | { outcome: "declined"; reason: string; terminal: boolean }
  | { outcome: "unknown"; reason: string }
  | { outcome: "skipped"; reason: string };

interface ChargeablePledge {
  id: string;
  userId: string;
  projectId: string;
  rewardId: string | null;
  amount: unknown;
  status: string;
  retryCount: number | null;
  metadata: unknown;
  confirmationEmailSent: boolean;
  whopPaymentMethodId: string | null;
  whopMemberId: string | null;
  project: { title: string };
}

const PLEDGE_SELECT = {
  id: true,
  userId: true,
  projectId: true,
  rewardId: true,
  amount: true,
  status: true,
  retryCount: true,
  metadata: true,
  confirmationEmailSent: true,
  whopPaymentMethodId: true,
  whopMemberId: true,
  project: { select: { title: true } },
} as const;

interface WhopPaymentLike {
  id: string;
  status?: string | null;
  substatus?: string | null;
  failure_message?: string | null;
  metadata?: Record<string, unknown> | null;
}

function paymentState(payment: WhopPaymentLike): "paid" | "failed" | "pending" {
  if (payment.status === "paid" || payment.substatus === "succeeded") return "paid";
  if (
    payment.substatus === "failed" ||
    payment.substatus === "canceled" ||
    payment.status === "void" ||
    payment.status === "uncollectible"
  ) {
    return "failed";
  }
  return "pending";
}

/**
 * The newest saved-card charge Whop holds for this pledge since `since`:
 * a paid one if there is one, else a pending one, else null.
 */
async function findExistingCharge(pledgeId: string, since: Date): Promise<WhopPaymentLike | null> {
  const config = await getWhopConfig();
  const client = await getWhopClient();
  let pending: WhopPaymentLike | null = null;
  let seen = 0;
  for await (const row of client.payments.list({
    company_id: config.companyId,
    created_after: since.toISOString(),
    first: 50,
  })) {
    const payment = row as unknown as WhopPaymentLike;
    if (payment.metadata?.pledgeId === pledgeId && payment.metadata?.type === "pledge_charge") {
      const state = paymentState(payment);
      if (state === "paid") return payment;
      if (state === "pending" && !pending) pending = payment;
    }
    if (++seen >= 1000) break;
  }
  return pending;
}

/**
 * Put a pledge back into the campaign totals. The exact reverse of
 * unwindCountedPledge, for a pledge that left them when it FAILED and is
 * now alive again. Call only after winning the status compare-and-set.
 */
async function recountPledge(pledge: {
  id: string;
  projectId: string;
  rewardId: string | null;
  amount: unknown;
  confirmationEmailSent: boolean;
}): Promise<void> {
  if (!pledge.confirmationEmailSent) return;
  await db.project.update({
    where: { id: pledge.projectId },
    data: { currentAmount: { increment: Number(pledge.amount) }, backerCount: { increment: 1 } },
  });
  // The backer already holds this order, so the slots come back even if
  // the tier has since sold out: raw increments, not the sold-out check.
  if (pledge.rewardId) {
    await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = "quantityClaimed" + 1 WHERE id = ${pledge.rewardId}`;
  }
  const addons = await db.pledgeAddon.findMany({
    where: { pledgeId: pledge.id },
    select: { addonId: true, quantity: true },
  });
  for (const a of addons) {
    await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = "quantityClaimed" + ${a.quantity} WHERE id = ${a.addonId}`;
  }
}

/** Money is in: complete the pledge. Safe to call from any path, any number of times. */
export async function completeWhopSavedPledge(pledgeId: string, paymentId: string, source: string): Promise<boolean> {
  const pledge = await db.pledge.findFirst({
    where: { id: pledgeId, deletedAt: null },
    select: { id: true, status: true, metadata: true, projectId: true, rewardId: true, amount: true, confirmationEmailSent: true },
  });
  if (!pledge || pledge.status === "COMPLETED") return false;

  const data = {
    status: "COMPLETED" as const,
    whopPaymentId: paymentId,
    chargedImmediately: true,
    retryCount: 0,
    nextRetryAt: null,
    lastFailureReason: null,
    metadata: withDcChargeState(pledge.metadata, null),
  };
  const fromPending = await db.pledge.updateMany({ where: { id: pledgeId, status: "PENDING" }, data });
  if (fromPending.count === 1) {
    log.info({ pledgeId, paymentId, source }, "Whop saved-card pledge completed");
    return true;
  }
  // A charge that settled after the pledge had already been marked FAILED
  // (its counters taken back out). The money is real, so the pledge is too:
  // complete it and put it back in the campaign totals.
  const fromFailed = await db.pledge.updateMany({ where: { id: pledgeId, status: "FAILED" }, data });
  if (fromFailed.count === 1) {
    await recountPledge(pledge);
    log.warn({ pledgeId, paymentId, source }, "Whop charge settled on a FAILED pledge; completed and re-counted");
    return true;
  }
  return false;
}

async function notifyBackerOfDecline(pledge: ChargeablePledge, reason: string): Promise<void> {
  try {
    const user = await db.user.findUnique({
      where: { id: pledge.userId },
      select: { email: true, name: true, deletedAt: true },
    });
    if (!user?.email || user.deletedAt) return;
    await sendPledgeChargeFailedEmail(
      user.email,
      user.name || "there",
      pledge.project.title,
      pledge.id,
      Number(pledge.amount),
      reason
    );
  } catch (err) {
    log.error({ pledgeId: pledge.id, err: String(err) }, "Could not send the declined-card email");
  }
}

/**
 * A charge was declined. Either schedule the next attempt or, when the
 * ladder is exhausted (or the creator turned auto-retry off), fail the
 * pledge and take it out of the campaign totals.
 */
export async function recordWhopChargeDecline(
  pledgeId: string,
  reason: string,
  opts: { autoRetry: boolean; countRetry?: boolean }
): Promise<{ terminal: boolean }> {
  const pledge = await db.pledge.findFirst({
    where: { id: pledgeId, deletedAt: null },
    select: PLEDGE_SELECT,
  });
  if (!pledge || pledge.status !== "PENDING") return { terminal: false };

  const state = readDcChargeState(pledge.metadata);
  const countRetry = opts.countRetry !== false;
  const newRetryCount = (pledge.retryCount || 0) + (countRetry ? 1 : 0);
  const cleanReason = reason.slice(0, 300);

  // Tell the backer the first time their card is declined, with a link to
  // replace it. Later automatic retries stay quiet.
  if (countRetry && newRetryCount === 1) {
    await notifyBackerOfDecline(pledge, cleanReason);
  }

  if (countRetry && (newRetryCount >= MAX_DC_RETRIES || !opts.autoRetry)) {
    const failed = await db.pledge.updateMany({
      where: { id: pledgeId, status: "PENDING" },
      data: {
        status: "FAILED",
        chargedImmediately: false,
        // No money was taken: a failed payment must not look like the
        // pledge's payment to refunds or disputes.
        whopPaymentId: null,
        retryCount: newRetryCount,
        nextRetryAt: null,
        lastFailureReason: opts.autoRetry
          ? `${cleanReason} (after ${newRetryCount} attempts)`
          : `${cleanReason} (auto-retry disabled for this campaign)`,
        metadata: withDcChargeState(pledge.metadata, null),
      },
    });
    if (failed.count > 0) await unwindCountedPledge(pledge);
    return { terminal: true };
  }

  const backoffHours = WHOP_RETRY_BACKOFF_HOURS[Math.min(Math.max(newRetryCount, 1) - 1, WHOP_RETRY_BACKOFF_HOURS.length - 1)];
  await db.pledge.updateMany({
    where: { id: pledgeId, status: "PENDING" },
    data: {
      // Release the claim so the next attempt can take it.
      chargedImmediately: false,
      whopPaymentId: null,
      retryCount: newRetryCount,
      ...(countRetry ? { nextRetryAt: new Date(Date.now() + backoffHours * 60 * 60 * 1000) } : {}),
      lastFailureReason: cleanReason,
      // The bank answered, so the next attempt is a new one.
      metadata: withDcChargeState(pledge.metadata, { attemptKey: nextAttemptKey(state.attemptKey) }),
    },
  });
  return { terminal: false };
}

/**
 * Charge one saved-card pledge now.
 *
 * `countRetry: false` is for a charge the backer asked for themselves
 * (Order Lock): a decline there is shown to them and must not use up one of
 * the automatic retries or schedule a backoff.
 */
export async function chargeWhopSavedPledge(
  pledgeId: string,
  opts: { autoRetry: boolean; countRetry?: boolean; source: string }
): Promise<WhopPledgeChargeOutcome> {
  const pledge: ChargeablePledge | null = await db.pledge.findFirst({
    where: { id: pledgeId, deletedAt: null },
    select: PLEDGE_SELECT,
  });
  if (!pledge) return { outcome: "skipped", reason: "Pledge not found" };
  if (pledge.status !== "PENDING") return { outcome: "skipped", reason: `Pledge is ${pledge.status}` };
  if (!pledge.whopPaymentMethodId || !pledge.whopMemberId) {
    return { outcome: "skipped", reason: "No saved Whop card on this pledge" };
  }

  // Atomic claim: concurrent workers see chargedImmediately = true and skip.
  const claimed = await db.pledge.updateMany({
    where: { id: pledge.id, status: "PENDING", chargedImmediately: false, deletedAt: null },
    data: { chargedImmediately: true },
  });
  if (claimed.count === 0) return { outcome: "skipped", reason: "Already being charged" };

  const state = readDcChargeState(pledge.metadata);
  const attempt = state.attemptKey ?? "attempt-1";

  try {
    // An earlier attempt ended without an answer. Find out what happened
    // before asking the bank again.
    if (state.uncertainSince) {
      const since = new Date(new Date(state.uncertainSince).getTime() - 10 * 60 * 1000);
      const existing = await findExistingCharge(pledge.id, since);
      if (existing) {
        if (paymentState(existing) === "paid") {
          await completeWhopSavedPledge(pledge.id, existing.id, `${opts.source}:recovered`);
          return { outcome: "paid", paymentId: existing.id };
        }
        await db.pledge.updateMany({ where: { id: pledge.id, status: "PENDING" }, data: { whopPaymentId: existing.id } });
        return { outcome: "pending", paymentId: existing.id };
      }
      // Whop has nothing for that attempt: it never arrived. Charge now.
    }

    const charge = await chargeWhopSavedCard({
      memberId: pledge.whopMemberId,
      paymentMethodId: pledge.whopPaymentMethodId,
      amountCents: Math.round(Number(pledge.amount) * 100),
      pledgeId: pledge.id,
      projectId: pledge.projectId,
      userId: pledge.userId,
      description: `Pledge to ${pledge.project.title}`,
      idempotencyKey: `pledge-${pledge.id}-${attempt}`,
    });

    if (charge.outcome === "paid") {
      await completeWhopSavedPledge(pledge.id, charge.paymentId, opts.source);
      return charge;
    }
    if (charge.outcome === "pending") {
      // Keep the claim: nothing may charge again while Whop decides. The
      // payment webhook, or the settle sweep, finishes it.
      await db.pledge.updateMany({
        where: { id: pledge.id, status: "PENDING" },
        data: { whopPaymentId: charge.paymentId },
      });
      return charge;
    }
    if (charge.outcome === "declined") {
      const { terminal } = await recordWhopChargeDecline(pledge.id, charge.reason, opts);
      return { outcome: "declined", reason: charge.reason, terminal };
    }

    // No answer. Never FAILED, never a new attempt label: release the claim
    // and flag the pledge so the next attempt looks before it charges.
    const newRetryCount = (pledge.retryCount || 0) + 1;
    const backoffHours = WHOP_RETRY_BACKOFF_HOURS[Math.min(newRetryCount - 1, WHOP_RETRY_BACKOFF_HOURS.length - 1)];
    await db.pledge.updateMany({
      where: { id: pledge.id, status: "PENDING" },
      data: {
        chargedImmediately: false,
        retryCount: newRetryCount,
        nextRetryAt: new Date(Date.now() + backoffHours * 60 * 60 * 1000),
        lastFailureReason: `No answer from Whop: ${charge.reason}`.slice(0, 300),
        metadata: withDcChargeState(pledge.metadata, {
          attemptKey: state.attemptKey,
          uncertainSince: state.uncertainSince ?? new Date().toISOString(),
        }),
      },
    });
    return charge;
  } catch (err) {
    // Our own failure (database, lookup). Whether a charge exists is
    // unknown, so treat it exactly like no answer.
    const reason = err instanceof Error ? err.message : String(err);
    log.error({ pledgeId: pledge.id, err: reason, source: opts.source }, "Whop saved-card charge threw");
    await db.pledge
      .updateMany({
        where: { id: pledge.id, status: "PENDING" },
        data: {
          chargedImmediately: false,
          nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
          metadata: withDcChargeState(pledge.metadata, {
            attemptKey: state.attemptKey,
            uncertainSince: state.uncertainSince ?? new Date().toISOString(),
          }),
        },
      })
      .catch(() => null);
    return { outcome: "unknown", reason };
  }
}

/**
 * A charge Whop accepted but had not settled. Read it again and finish:
 * complete the pledge, record the decline, or keep waiting.
 */
export async function settleWhopPendingCharge(
  pledgeId: string,
  paymentId: string,
  opts: { autoRetry: boolean }
): Promise<"paid" | "declined" | "pending"> {
  const client = await getWhopClient();
  const payment = (await client.payments.retrieve(paymentId)) as unknown as WhopPaymentLike;
  const state = paymentState(payment);
  if (state === "paid") {
    await completeWhopSavedPledge(pledgeId, paymentId, "settle-sweep");
    return "paid";
  }
  if (state === "failed") {
    await recordWhopChargeDecline(pledgeId, payment.failure_message || "Card charge failed", opts);
    return "declined";
  }
  return "pending";
}

/**
 * May the backer replace the saved card on this pledge? Yes for a Whop
 * saved-card pledge that is waiting to be charged or whose charge failed,
 * while the campaign can still collect. Not while a charge is in flight,
 * and not once money has been taken.
 */
export function canReplaceWhopCard(p: {
  paymentProcessor: string | null;
  status: string;
  chargedImmediately: boolean;
  whopPaymentMethodId: string | null;
  whopPaymentId: string | null;
  projectStatus: string;
}): boolean {
  if (p.paymentProcessor !== "WHOP" || !p.whopPaymentMethodId || p.whopPaymentId) return false;
  if (p.projectStatus !== "LIVE" && p.projectStatus !== "FUNDED") return false;
  if (p.status === "FAILED") return true;
  return p.status === "PENDING" && !p.chargedImmediately;
}

/**
 * A backer replaced the card on a pledge whose charge was declined.
 *
 * Stores the new card and makes the pledge chargeable again: a pledge
 * waiting on a retry is due immediately, and one that had FAILED goes back
 * to PENDING and back into the campaign totals (it came out of them when it
 * failed). The funded-campaign cron then charges the new card.
 */
export async function applyWhopCardUpdate(input: {
  pledgeId: string;
  card: WhopSavedCard;
  source: string;
}): Promise<{ ok: boolean; status: "updated" | "revived" | "unchanged" | "not_applicable" }> {
  const pledge = await db.pledge.findFirst({
    where: { id: input.pledgeId, deletedAt: null },
    select: {
      id: true,
      status: true,
      paymentProcessor: true,
      projectId: true,
      rewardId: true,
      amount: true,
      metadata: true,
      confirmationEmailSent: true,
      whopPaymentMethodId: true,
      whopPaymentId: true,
    },
  });
  if (!pledge || pledge.paymentProcessor !== "WHOP" || pledge.whopPaymentId) {
    return { ok: false, status: "not_applicable" };
  }
  if (pledge.whopPaymentMethodId === input.card.paymentMethodId && pledge.status === "PENDING") {
    return { ok: true, status: "unchanged" };
  }
  const cardData = {
    whopPaymentMethodId: input.card.paymentMethodId,
    whopMemberId: input.card.memberId,
    whopSetupIntentId: input.card.setupIntentId,
    chargedImmediately: false,
    retryCount: 0,
    nextRetryAt: null,
    lastFailureReason: null,
    metadata: withDcChargeState(pledge.metadata, null),
  };

  if (pledge.status === "PENDING") {
    // Only while no charge is in flight (chargedImmediately is the claim).
    const updated = await db.pledge.updateMany({
      where: { id: pledge.id, status: "PENDING", chargedImmediately: false, whopPaymentId: null },
      data: cardData,
    });
    log.info({ pledgeId: pledge.id, source: input.source, applied: updated.count }, "Whop card replaced on pending pledge");
    return updated.count === 1 ? { ok: true, status: "updated" } : { ok: false, status: "not_applicable" };
  }

  if (pledge.status === "FAILED") {
    const revived = await db.pledge.updateMany({
      where: { id: pledge.id, status: "FAILED", whopPaymentId: null },
      data: { ...cardData, status: "PENDING" },
    });
    if (revived.count !== 1) return { ok: false, status: "not_applicable" };
    await recountPledge(pledge);
    log.info({ pledgeId: pledge.id, source: input.source }, "Whop card replaced; failed pledge revived");
    return { ok: true, status: "revived" };
  }

  return { ok: false, status: "not_applicable" };
}
