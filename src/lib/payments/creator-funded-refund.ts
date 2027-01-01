import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { formatError } from "@/lib/errors";
import { auditLog } from "@/lib/audit";
import { alertAdmins } from "@/lib/admin-alerts";
import { createNotification } from "@/lib/notifications/core";
import { chargeDcSavedPaymentMethod, lookupDcPayment } from "@/lib/payments/divinitycoin/saved-cards";
import { requestDcRefund } from "@/lib/payments/divinitycoin/refunds";
import { refundDcPledge } from "@/lib/payments/divinitycoin/pledge-refunds";
import { refundPledgeMoney } from "@/lib/payments/refund-pledge";
import { resolveVaultedChargebackCard } from "@/lib/payments/chargeback-recoup";
import { getPayPalConfig, getPayPalAccessToken } from "@/lib/payments/paypal";
import { refundPayPalConnectCapture } from "@/lib/payments/paypal-connect";
import { isCampaignClosedForRefunds } from "@/lib/payments/refund-policy";
import { computeRefundBalanceImpact, loadRefundImpactInputs } from "@/lib/payouts/refund-balance-impact";
import {
  sendBackerRefundProcessedEmail,
  sendCreatorFundedRefundChargedEmail,
  sendCreatorFundedRefundFailedEmail,
} from "@/lib/email/email-templates-misc";

const log = logger.child({ module: "creator-funded-refund" });

// Refunding a backer after the campaign has closed.
//
// Once a campaign closes its money is settled (or settling) to the creator,
// so a refund can no longer come out of campaign funds. The creator can
// still refund a backer, and this is how:
//
//   1. The refund amount is charged to the creator's chargeback protection
//      card (the DivinityCoin vault token, off-session — the same way a
//      dispute is recouped). Nothing else happens until that succeeds.
//   2. The backer is refunded through the pledge's own processor
//      (DivinityCoin, Whop, PayPal, PayPal Connect).
//   3. The pledge, project totals and payout ledger are updated. The
//      creator's payout balance is credited what the refund took off it,
//      so the ledger reads as it did before: the creator paid out of pocket.
//
// If the card charge fails for any reason, nothing has moved: the row stays
// AWAITING_CARD with the decline reason, the creator is told to update the
// card, and the refund waits for them to press Retry. Nothing retries on its
// own. If the processor refund fails after the card was charged, the charge
// is sent back to the card; if even that is unclear, the row is parked
// NEEDS_REVIEW and admins are alerted — money never sits in limbo silently.

/** DivinityCoin / Stripe will not charge less than this. */
export const MIN_CARD_CHARGE_USD = 0.5;

const OPEN_STATUSES = ["AWAITING_CARD", "CHARGED", "NEEDS_REVIEW"] as const;
const LEASE_MS = 5 * 60 * 1000;

const isAdminRole = (role: string) => role === "ADMIN" || role === "SUPER_ADMIN";
const r2 = (n: number) => Math.round(n * 100) / 100;

/** The reconciliation key sent to DC for the card charge; never a pledge id. */
export const dcKeyForFundedRefund = (recordId: string) => `cfr:${recordId}`;

export type FundedRefundErrorCode =
  | "INVALID"
  | "NOT_CLOSED"
  | "NOT_REFUNDABLE"
  | "CARD_REQUIRED"
  | "CARD_DECLINED"
  | "IN_PROGRESS"
  | "REFUND_FAILED_REVERSED"
  | "NEEDS_REVIEW";

export type FundedRefundOutcome =
  | {
      ok: true;
      recordId: string;
      amount: number;
      isPartial: boolean;
      /** Null when the campaign is admin-owned and no card was charged. */
      cardLabel: string | null;
      feesRetained: number;
    }
  | { ok: false; code: FundedRefundErrorCode; error: string; httpStatus: number; recordId?: string };

export interface RefundFundingCard {
  brand: string | null;
  lastFour: string;
  expMonth: number;
  expYear: number;
  vaulted: boolean;
  expired: boolean;
}

export interface PendingFundedRefund {
  id: string;
  status: string;
  amount: number;
  isPartial: boolean;
  reason: string;
  chargeError: string | null;
  refundError: string | null;
  chargeAttempts: number;
  createdAt: string;
}

export interface RefundFunding {
  /** The campaign has closed: refunds are funded from the protection card. */
  closed: boolean;
  /** Admin-owned campaign: refunds go straight through, no card charge. */
  cardChargeWaived: boolean;
  card: RefundFundingCard | null;
  /** True when a refund could be started right now (closed + chargeable card, or waived). */
  canFund: boolean;
  minAmount: number;
  pending: PendingFundedRefund | null;
  /** Refund already issued on this pledge in parts; caps a further partial refund. */
  alreadyRefunded: number;
}

function cardIsExpired(expMonth: number, expYear: number): boolean {
  if (!expMonth || !expYear) return false;
  const now = new Date();
  return expYear < now.getFullYear() || (expYear === now.getFullYear() && expMonth < now.getMonth() + 1);
}

/** Partial refunds already issued on a pledge, from the fulfillment activity the payout math reads. */
async function partialRefundedOnPledge(pledgeId: string): Promise<number> {
  const rows = await db.fulfillmentActivity.findMany({
    where: { pledgeId, type: "REFUND_ISSUED" },
    select: { metadata: true },
  });
  let total = 0;
  for (const a of rows) {
    const meta = a.metadata as { isPartialRefund?: boolean; refundAmount?: number | string } | null;
    if (meta?.isPartialRefund) total = r2(total + Number(meta.refundAmount || 0));
  }
  return total;
}

function toPending(r: {
  id: string;
  status: string;
  amount: unknown;
  isPartial: boolean;
  reason: string;
  chargeError: string | null;
  refundError: string | null;
  chargeAttempts: number;
  createdAt: Date;
}): PendingFundedRefund {
  return {
    id: r.id,
    status: r.status,
    amount: Number(r.amount),
    isPartial: r.isPartial,
    reason: r.reason,
    chargeError: r.chargeError,
    refundError: r.refundError,
    chargeAttempts: r.chargeAttempts,
    createdAt: r.createdAt.toISOString(),
  };
}

/**
 * What the refund dialog needs to tell the creator before they press the
 * button: whether this refund will hit their card, which card, and whether
 * an earlier attempt is waiting on a card update.
 */
export async function describeRefundFunding(params: {
  pledgeId: string;
  projectId: string;
  project: { status: string; endDate: Date | string | null };
  creatorRole: string;
}): Promise<RefundFunding> {
  const closed = isCampaignClosedForRefunds(params.project);
  const [card, pending, alreadyRefunded] = await Promise.all([
    db.creatorChargebackCard.findUnique({
      where: { projectId: params.projectId },
      select: { cardBrand: true, cardLastFour: true, expMonth: true, expYear: true, divinityCoinPaymentMethodId: true },
    }),
    db.creatorFundedRefund.findFirst({
      where: { pledgeId: params.pledgeId, status: { in: [...OPEN_STATUSES] } },
      orderBy: { createdAt: "desc" },
    }),
    partialRefundedOnPledge(params.pledgeId),
  ]);
  const cardChargeWaived = closed && isAdminRole(params.creatorRole);
  const cardInfo: RefundFundingCard | null = card
    ? {
        brand: card.cardBrand,
        lastFour: card.cardLastFour,
        expMonth: card.expMonth,
        expYear: card.expYear,
        vaulted: !!card.divinityCoinPaymentMethodId,
        expired: cardIsExpired(card.expMonth, card.expYear),
      }
    : null;
  return {
    closed,
    cardChargeWaived,
    card: cardInfo,
    canFund: closed && (cardChargeWaived || (!!cardInfo?.vaulted && !cardInfo.expired)),
    minAmount: MIN_CARD_CHARGE_USD,
    pending: pending ? toPending(pending) : null,
    alreadyRefunded,
  };
}

// ── Starting a refund ────────────────────────────────────────────────────

type PledgeForRefund = NonNullable<Awaited<ReturnType<typeof loadPledge>>>;

async function loadPledge(pledgeId: string) {
  return db.pledge.findFirst({
    where: { id: pledgeId, deletedAt: null },
    select: {
      id: true,
      amount: true,
      status: true,
      projectId: true,
      userId: true,
      rewardId: true,
      backerNumber: true,
      confirmationEmailSent: true,
      paymentProcessor: true,
      divinityCoinPaymentId: true,
      whopPaymentId: true,
      paypalOrderId: true,
      paypalAuthorizationId: true,
      paypalConnectCaptureId: true,
      chargedImmediately: true,
      metadata: true,
      user: { select: { id: true, name: true, email: true } },
      project: {
        select: {
          id: true,
          title: true,
          status: true,
          endDate: true,
          creatorId: true,
          creator: { select: { id: true, role: true, email: true, name: true } },
        },
      },
    },
  });
}

/**
 * Which processor reference the refund will use, or why there is none.
 * Checked BEFORE the creator's card is charged so a pledge we cannot refund
 * never costs them anything.
 */
export function preflightProcessorRefund(pledge: {
  paymentProcessor: string;
  divinityCoinPaymentId: string | null;
  whopPaymentId: string | null;
  paypalOrderId: string | null;
  paypalConnectCaptureId: string | null;
}): { ok: true } | { ok: false; error: string } {
  switch (pledge.paymentProcessor) {
    case "DIVINITYCOIN":
      return pledge.divinityCoinPaymentId
        ? { ok: true }
        : { ok: false, error: "No Divinity Payments charge is recorded for this pledge, so it cannot be refunded automatically. Contact support." };
    case "WHOP":
      return pledge.whopPaymentId
        ? { ok: true }
        : { ok: false, error: "No Whop payment id is recorded for this pledge. Refund it from your Whop dashboard, then mark it refunded with support." };
    case "PAYPAL":
      return pledge.paypalOrderId
        ? { ok: true }
        : { ok: false, error: "No PayPal order is recorded for this pledge, so it cannot be refunded automatically. Contact support." };
    case "PAYPAL_CONNECT":
      return pledge.paypalConnectCaptureId
        ? { ok: true }
        : { ok: false, error: "No PayPal capture is recorded for this pledge, so it cannot be refunded automatically. Contact support." };
    default:
      return { ok: false, error: `Refunds for ${pledge.paymentProcessor} pledges are handled by support.` };
  }
}

export async function startCreatorFundedRefund(params: {
  pledgeId: string;
  actorId: string;
  /** Omit for a full refund. */
  amount?: number | null;
  reason: string;
  notifyBacker?: boolean;
  refundRequestId?: string | null;
}): Promise<FundedRefundOutcome> {
  const pledge = await loadPledge(params.pledgeId);
  if (!pledge) return { ok: false, code: "INVALID", error: "Pledge not found", httpStatus: 404 };
  if (pledge.status !== "COMPLETED") {
    return { ok: false, code: "INVALID", error: "Only completed pledges can be refunded.", httpStatus: 400 };
  }
  if (!isCampaignClosedForRefunds(pledge.project)) {
    return { ok: false, code: "NOT_CLOSED", error: "The campaign is still running; refund it from campaign funds.", httpStatus: 400 };
  }

  const totalPaid = Number(pledge.amount);
  const alreadyRefunded = await partialRefundedOnPledge(pledge.id);
  const remaining = r2(totalPaid - alreadyRefunded);
  const requested = params.amount == null ? remaining : r2(Number(params.amount));
  if (!Number.isFinite(requested) || requested <= 0) {
    return { ok: false, code: "INVALID", error: "Refund amount must be greater than zero.", httpStatus: 400 };
  }
  if (requested > remaining + 0.005) {
    return {
      ok: false,
      code: "INVALID",
      error:
        alreadyRefunded > 0
          ? `Only $${remaining.toFixed(2)} of this pledge is left to refund ($${alreadyRefunded.toFixed(2)} was already refunded).`
          : "Refund amount cannot exceed what the backer paid.",
      httpStatus: 400,
    };
  }
  if (requested < MIN_CARD_CHARGE_USD) {
    return { ok: false, code: "INVALID", error: `Refunds funded from your card must be at least $${MIN_CARD_CHARGE_USD.toFixed(2)}.`, httpStatus: 400 };
  }
  const isPartial = requested < remaining - 0.005 || alreadyRefunded > 0;

  const preflight = preflightProcessorRefund(pledge);
  if (!preflight.ok) return { ok: false, code: "NOT_REFUNDABLE", error: preflight.error, httpStatus: 400 };

  // One open attempt per pledge. A declined attempt for the same amount is
  // simply retried; a different amount replaces it; anything mid-flight or
  // parked for review blocks a new one.
  const open = await db.creatorFundedRefund.findFirst({
    where: { pledgeId: pledge.id, status: { in: [...OPEN_STATUSES] } },
    orderBy: { createdAt: "desc" },
  });
  let recordId: string;
  if (open && open.status === "AWAITING_CARD") {
    if (Math.abs(Number(open.amount) - requested) < 0.005) {
      recordId = open.id;
      await db.creatorFundedRefund.update({
        where: { id: open.id },
        data: { reason: params.reason.slice(0, 2000), notifyBacker: params.notifyBacker !== false, requestedById: params.actorId },
      });
    } else {
      await db.creatorFundedRefund.update({ where: { id: open.id }, data: { status: "CANCELLED" } });
      recordId = await createRecord(pledge, params, requested, isPartial);
    }
  } else if (open) {
    return {
      ok: false,
      code: open.status === "NEEDS_REVIEW" ? "NEEDS_REVIEW" : "IN_PROGRESS",
      error:
        open.status === "NEEDS_REVIEW"
          ? "An earlier refund of this pledge needs a look from IndieCrowdfund support before more money can move. Support has been alerted."
          : "A refund of this pledge is already being processed.",
      httpStatus: 409,
      recordId: open.id,
    };
  } else {
    recordId = await createRecord(pledge, params, requested, isPartial);
  }

  return runFundedRefund(recordId, params.actorId);
}

async function createRecord(
  pledge: PledgeForRefund,
  params: { actorId: string; reason: string; notifyBacker?: boolean; refundRequestId?: string | null },
  amount: number,
  isPartial: boolean
): Promise<string> {
  const row = await db.creatorFundedRefund.create({
    data: {
      pledgeId: pledge.id,
      projectId: pledge.projectId,
      creatorId: pledge.project.creatorId,
      requestedById: params.actorId,
      refundRequestId: params.refundRequestId ?? null,
      amount,
      isPartial,
      reason: params.reason.slice(0, 2000),
      notifyBacker: params.notifyBacker !== false,
      processor: pledge.paymentProcessor,
      chargeIdempotencyKey: `cfr:${randomUUID()}`,
      status: "AWAITING_CARD",
    },
    select: { id: true },
  });
  return row.id;
}

/** The creator pressed Retry after updating their card. */
export async function retryCreatorFundedRefund(recordId: string, actorId: string): Promise<FundedRefundOutcome> {
  const row = await db.creatorFundedRefund.findUnique({ where: { id: recordId }, select: { status: true } });
  if (!row) return { ok: false, code: "INVALID", error: "Refund attempt not found", httpStatus: 404 };
  if (row.status === "COMPLETED") return { ok: false, code: "INVALID", error: "This refund has already been sent.", httpStatus: 409, recordId };
  if (row.status === "NEEDS_REVIEW") {
    return { ok: false, code: "NEEDS_REVIEW", error: "This refund needs a look from IndieCrowdfund support before it can be retried.", httpStatus: 409, recordId };
  }
  if (row.status !== "AWAITING_CARD" && row.status !== "CHARGED") {
    return { ok: false, code: "INVALID", error: "This refund attempt is closed. Start a new refund.", httpStatus: 409, recordId };
  }
  return runFundedRefund(recordId, actorId);
}

// ── The two-step run ─────────────────────────────────────────────────────

async function runFundedRefund(recordId: string, actorId: string): Promise<FundedRefundOutcome> {
  const leaseCutoff = new Date(Date.now() - LEASE_MS);
  const claimed = await db.creatorFundedRefund.updateMany({
    where: { id: recordId, status: { in: ["AWAITING_CARD", "CHARGED"] }, OR: [{ lockedAt: null }, { lockedAt: { lt: leaseCutoff } }] },
    data: { lockedAt: new Date() },
  });
  if (claimed.count === 0) {
    return { ok: false, code: "IN_PROGRESS", error: "This refund is already being processed. Give it a minute and refresh.", httpStatus: 409, recordId };
  }
  try {
    return await runClaimed(recordId, actorId);
  } finally {
    await db.creatorFundedRefund.updateMany({ where: { id: recordId }, data: { lockedAt: null } }).catch(() => {});
  }
}

async function runClaimed(recordId: string, actorId: string): Promise<FundedRefundOutcome> {
  const record = await db.creatorFundedRefund.findUnique({ where: { id: recordId } });
  if (!record) return { ok: false, code: "INVALID", error: "Refund attempt not found", httpStatus: 404 };
  const pledge = await loadPledge(record.pledgeId);
  if (!pledge) return { ok: false, code: "INVALID", error: "Pledge not found", httpStatus: 404 };
  if (pledge.status !== "COMPLETED") {
    await db.creatorFundedRefund.update({ where: { id: recordId }, data: { status: "CANCELLED", refundError: `Pledge is ${pledge.status}` } });
    return { ok: false, code: "INVALID", error: `This pledge is already ${pledge.status.toLowerCase()}.`, httpStatus: 409, recordId };
  }

  const amount = Number(record.amount);
  const amountCents = Math.round(amount * 100);
  const backerLabel = pledge.backerNumber ? `Backer #${pledge.backerNumber}` : pledge.user.name || "a backer";
  const waived = isAdminRole(pledge.project.creator.role);

  // Step 1: the creator's card.
  if (record.status === "AWAITING_CARD" && !waived) {
    const charge = await chargeCard(record, pledge, amountCents, backerLabel);
    if (!charge.ok) return charge.outcome;
  }

  // Step 2: the backer's processor.
  const impactInputs = await loadRefundImpactInputs(pledge.projectId);
  const impact = impactInputs
    ? computeRefundBalanceImpact({ ...impactInputs, refundAmount: amount, isPartial: record.isPartial })
    : { balanceCredit: amount, feesRetained: 0 };

  const refund = await executeProcessorRefund(pledge, record.id, amountCents, record.isPartial, record.reason);
  if (!refund.ok) {
    return handleRefundFailure(record.id, pledge, amount, backerLabel, refund, waived);
  }

  await finalizeRefund(record.id, pledge, amount, record.isPartial, record.reason, record.notifyBacker, refund.reference, impact, waived);

  const fresh = await db.creatorFundedRefund.findUnique({ where: { id: recordId }, select: { cardBrand: true, cardLastFour: true } });
  const cardLabel = fresh?.cardLastFour ? `${fresh.cardBrand ?? "Card"} •••• ${fresh.cardLastFour}` : null;

  auditLog({
    action: "CREATOR_FUNDED_REFUND",
    actorId,
    targetType: "PROJECT",
    targetId: pledge.projectId,
    details: { recordId, pledgeId: pledge.id, amount, isPartial: record.isPartial, processor: pledge.paymentProcessor, cardCharged: !waived, feesRetained: impact.feesRetained },
  });

  return { ok: true, recordId, amount, isPartial: record.isPartial, cardLabel, feesRetained: waived ? 0 : impact.feesRetained };
}

async function chargeCard(
  record: NonNullable<Awaited<ReturnType<typeof db.creatorFundedRefund.findUnique>>>,
  pledge: PledgeForRefund,
  amountCents: number,
  backerLabel: string
): Promise<{ ok: true } | { ok: false; outcome: FundedRefundOutcome }> {
  const dcKey = dcKeyForFundedRefund(record.id);
  const amount = amountCents / 100;

  // A retry after a network-uncertain attempt must not double-charge: look
  // for a succeeded charge under this record's key before asking again.
  if (record.chargeAttempts > 0) {
    const lookup = await lookupDcPayment(dcKey);
    if (lookup.success) {
      const prior = lookup.attempts.find((a) => a.status === "succeeded" && Number(a.amount) === amountCents);
      if (prior?.paymentIntentId) {
        await markCharged(record.id, prior.paymentIntentId, null);
        return { ok: true };
      }
    }
  }

  const card = await resolveVaultedChargebackCard(pledge.projectId);
  if (!card) {
    const reason = "No verified chargeback protection card on file";
    await recordChargeFailure(record.id, reason, false);
    await notifyChargeFailed(pledge, amount, backerLabel, reason, false);
    return {
      ok: false,
      outcome: { ok: false, code: "CARD_REQUIRED", error: `${reason}. Add your card below, then retry the refund.`, httpStatus: 402, recordId: record.id },
    };
  }

  // A decline is a definitive answer and must carry a NEW idempotency key to
  // re-ask the bank; a network error reuses the key (see saved-cards.ts).
  const attemptNo = record.chargeAttempts + 1;
  const result = await chargeDcSavedPaymentMethod({
    platformUserId: card.creatorId,
    paymentMethodId: card.paymentMethodId,
    amount: amountCents,
    pledgeId: dcKey,
    idempotencyKey: `${record.chargeIdempotencyKey}:${attemptNo}`,
    projectId: pledge.projectId,
    description: `Backer refund — ${pledge.project.title} (${backerLabel})`,
    statement_descriptor: "ICF REFUND",
    ...card.origin,
  });

  if (result.success && result.status !== "failed") {
    await markCharged(record.id, result.paymentIntentId || null, card);
    log.info({ recordId: record.id, paymentIntentId: result.paymentIntentId, amount }, "Creator card charged for funded refund");
    return { ok: true };
  }

  if (result.code === "idempotency_key_in_use") {
    return { ok: false, outcome: { ok: false, code: "IN_PROGRESS", error: "The card charge is still being processed. Give it a minute and refresh.", httpStatus: 409, recordId: record.id } };
  }

  const decided = !!(result.code || result.declineCode);
  const reason = result.declineCode || result.code || result.error || "Card declined";
  await recordChargeFailure(record.id, reason, decided);
  await notifyChargeFailed(pledge, amount, backerLabel, reason, false);
  log.warn({ recordId: record.id, reason, decided }, "Creator card charge for funded refund failed");
  return {
    ok: false,
    outcome: {
      ok: false,
      code: "CARD_DECLINED",
      error: decided
        ? `Your chargeback protection card was declined (${humanDecline(reason)}). Nothing has been refunded. Update your card below and retry.`
        : `We could not reach the card processor (${reason}). Nothing has been refunded. Try again in a minute.`,
      httpStatus: 402,
      recordId: record.id,
    },
  };
}

function humanDecline(reason: string): string {
  return reason.replace(/_/g, " ");
}

async function markCharged(recordId: string, paymentIntentId: string | null, card: { cardBrand: string | null; cardLastFour: string } | null) {
  await db.creatorFundedRefund.updateMany({
    where: { id: recordId, status: "AWAITING_CARD" },
    data: {
      status: "CHARGED",
      divinityCoinPaymentId: paymentIntentId,
      chargedAt: new Date(),
      chargeError: null,
      chargeAttempts: { increment: 1 },
      ...(card ? { cardBrand: card.cardBrand, cardLastFour: card.cardLastFour } : {}),
    },
  });
}

async function recordChargeFailure(recordId: string, reason: string, decided: boolean) {
  await db.creatorFundedRefund.update({
    where: { id: recordId },
    data: {
      status: "AWAITING_CARD",
      chargeError: reason.slice(0, 500),
      // Only a decided decline burns the attempt number; a network blip
      // retries under the same idempotency key.
      ...(decided ? { chargeAttempts: { increment: 1 } } : {}),
    },
  });
}

async function notifyChargeFailed(pledge: PledgeForRefund, amount: number, backerLabel: string, reason: string, reversed: boolean) {
  await createNotification({
    userId: pledge.project.creatorId,
    type: "CHARGEBACK_RECEIVED",
    title: reversed ? "Refund could not be sent — card charge reversed" : "Refund not sent: update your protection card",
    message: reversed
      ? `The $${amount.toFixed(2)} refund to ${backerLabel} on "${pledge.project.title}" could not be sent by the payment processor (${reason}). The charge to your card was reversed. The backer has not been refunded.`
      : `The $${amount.toFixed(2)} refund to ${backerLabel} on "${pledge.project.title}" was not sent: the charge to your chargeback protection card failed (${humanDecline(reason)}). Update your card and retry the refund.`,
    actionUrl: "/dashboard",
    projectId: pledge.projectId,
  }).catch(() => {});
  if (pledge.project.creator.email) {
    await sendCreatorFundedRefundFailedEmail({
      email: pledge.project.creator.email,
      creatorName: pledge.project.creator.name || "there",
      projectTitle: pledge.project.title,
      backerLabel,
      amount,
      reason: humanDecline(reason),
      reversed,
    }).catch((err) => log.warn({ err: String(err) }, "funded refund failed email failed"));
  }
}

// ── Processor refunds ────────────────────────────────────────────────────

type ProcessorRefundResult =
  | { ok: true; reference: string | null }
  | { ok: false; error: string; uncertain: boolean; partialCents?: number };

const NETWORK_ERROR = /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket hang up/i;

async function executeProcessorRefund(
  pledge: PledgeForRefund,
  recordId: string,
  amountCents: number,
  isPartial: boolean,
  reason: string
): Promise<ProcessorRefundResult> {
  const amount = amountCents / 100;
  try {
    switch (pledge.paymentProcessor) {
      case "DIVINITYCOIN":
      case "WHOP": {
        // Every charge behind the order, on whichever processor took it:
        // a Divinity Payments pledge can carry Whop add-on payments, and a
        // Whop pledge can carry more than its checkout payment.
        const res = await refundPledgeMoney({
          pledge: {
            id: pledge.id,
            userId: pledge.userId,
            paymentProcessor: pledge.paymentProcessor,
            divinityCoinPaymentId: pledge.divinityCoinPaymentId,
            whopPaymentId: pledge.whopPaymentId,
            metadata: pledge.metadata,
          },
          amountCents,
          reason,
          requestedBy: "creator",
          purpose: "creator-funded-refund",
          description: isPartial
            ? `Partial refund ($${amount.toFixed(2)} of $${Number(pledge.amount).toFixed(2)}) for pledge on "${pledge.project.title}" — funded by creator's card`
            : `Refund for pledge on "${pledge.project.title}" — funded by creator's card`,
          ledgerMetadata: { fundedByCreatorCard: true, creatorFundedRefundId: recordId, projectId: pledge.projectId },
          excludeBalanceCharges: isPartial,
        });
        if (res.success) return { ok: true, reference: res.parts.map((r) => r.reference).filter(Boolean).join(",") || null };
        return { ok: false, error: res.error, uncertain: !!res.uncertain || res.refundedCents > 0, partialCents: res.refundedCents };
      }
      case "PAYPAL": {
        const cfg = await getPayPalConfig();
        const token = await getPayPalAccessToken();
        if (pledge.paypalAuthorizationId && !pledge.chargedImmediately) {
          return { ok: false, error: "This PayPal pledge was never captured; there is nothing to refund.", uncertain: false };
        }
        const orderRes = await fetch(`${cfg.baseUrl}/v2/checkout/orders/${pledge.paypalOrderId}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!orderRes.ok) return { ok: false, error: `PayPal order lookup failed (${orderRes.status})`, uncertain: false };
        const order = await orderRes.json();
        const captureId = order?.purchase_units?.[0]?.payments?.captures?.[0]?.id as string | undefined;
        if (!captureId) return { ok: false, error: "PayPal capture not found for this pledge.", uncertain: false };
        const body: Record<string, unknown> = { note_to_payer: reason.slice(0, 255) };
        if (isPartial) body.amount = { currency_code: "USD", value: amount.toFixed(2) };
        const refundRes = await fetch(`${cfg.baseUrl}/v2/payments/captures/${captureId}/refund`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "PayPal-Request-Id": `cfr_${recordId}` },
          body: JSON.stringify(body),
        });
        if (!refundRes.ok) {
          const text = await refundRes.text();
          log.error({ pledgeId: pledge.id, status: refundRes.status, body: text.slice(0, 500) }, "PayPal refund failed");
          return { ok: false, error: `PayPal refused the refund (${refundRes.status})`, uncertain: refundRes.status >= 500 };
        }
        const data = (await refundRes.json()) as { id?: string };
        return { ok: true, reference: data.id ?? captureId };
      }
      case "PAYPAL_CONNECT": {
        const data = await refundPayPalConnectCapture(pledge.paypalConnectCaptureId!, isPartial ? amount : undefined);
        return { ok: true, reference: data.id };
      }
      default:
        return { ok: false, error: `No refund path for ${pledge.paymentProcessor}`, uncertain: false };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ err: formatError(err), pledgeId: pledge.id, processor: pledge.paymentProcessor }, "Processor refund threw");
    return { ok: false, error: message.slice(0, 300), uncertain: NETWORK_ERROR.test(message) };
  }
}

async function handleRefundFailure(
  recordId: string,
  pledge: PledgeForRefund,
  amount: number,
  backerLabel: string,
  failure: Extract<ProcessorRefundResult, { ok: false }>,
  waived: boolean
): Promise<FundedRefundOutcome> {
  const record = await db.creatorFundedRefund.findUnique({ where: { id: recordId } });
  const processorLabel = pledge.paymentProcessor === "DIVINITYCOIN" ? "Divinity Payments" : pledge.paymentProcessor === "PAYPAL_CONNECT" ? "PayPal" : pledge.paymentProcessor[0] + pledge.paymentProcessor.slice(1).toLowerCase();

  // No decision from the processor (or part of the money moved): no
  // automatic reversal — it could end with both the refund and the
  // reversal landing. Park it and get a human.
  if (failure.uncertain) {
    await db.creatorFundedRefund.update({
      where: { id: recordId },
      data: { status: "NEEDS_REVIEW", refundError: failure.error.slice(0, 500) },
    });
    await alertAdmins({
      title: `Creator-funded refund needs review: $${amount.toFixed(2)} on "${pledge.project.title}"`,
      message: `The creator's card was ${waived ? "not charged (admin-owned campaign)" : `charged $${amount.toFixed(2)}${record?.divinityCoinPaymentId ? ` (${record.divinityCoinPaymentId})` : ""}`}, then the ${processorLabel} refund for pledge ${pledge.id} (${backerLabel}) got no clear answer: ${failure.error}${failure.partialCents ? ` — $${(failure.partialCents / 100).toFixed(2)} of it did go through.` : ""} Check the processor, then settle the record from the payouts dialog.`,
      actionUrl: "/admin/payouts",
      throttleKey: `cfr-review:${recordId}`,
      throttleMinutes: 60,
    }).catch(() => {});
    return {
      ok: false,
      code: "NEEDS_REVIEW",
      error: `The ${processorLabel} refund did not give a clear answer. Nothing more will move until IndieCrowdfund support has checked it; they have been alerted.`,
      httpStatus: 409,
      recordId,
    };
  }

  // Decisive refusal: give the creator their money back.
  if (!waived && record?.divinityCoinPaymentId) {
    const reversal = await requestDcRefund({
      pledgeId: dcKeyForFundedRefund(recordId),
      paymentId: record.divinityCoinPaymentId,
      amountCents: Math.round(amount * 100),
      reason: `Backer refund could not be sent: ${failure.error}`.slice(0, 200),
      requestedBy: "system",
      purpose: "creator-refund-reversal",
      idempotencyKey: `cfr-reversal:${recordId}`,
      chargedCents: Math.round(amount * 100),
    });
    if (!reversal.success) {
      await db.creatorFundedRefund.update({
        where: { id: recordId },
        data: { status: "NEEDS_REVIEW", refundError: `${failure.error} · reversal failed: ${reversal.error}`.slice(0, 500) },
      });
      await alertAdmins({
        title: `Creator charged, refund failed, reversal failed: $${amount.toFixed(2)} on "${pledge.project.title}"`,
        message: `Card charge ${record.divinityCoinPaymentId} for pledge ${pledge.id} (${backerLabel}) succeeded, the ${processorLabel} refund was refused (${failure.error}), and sending the charge back failed (${reversal.error}). The creator is out $${amount.toFixed(2)} until this is resolved.`,
        actionUrl: "/admin/payouts",
        throttleKey: `cfr-review:${recordId}`,
        throttleMinutes: 60,
      }).catch(() => {});
      return {
        ok: false,
        code: "NEEDS_REVIEW",
        error: `The ${processorLabel} refund was refused and the charge to your card could not be reversed automatically. Support has been alerted and will sort it out.`,
        httpStatus: 409,
        recordId,
      };
    }
    await db.creatorFundedRefund.update({
      where: { id: recordId },
      data: { status: "CHARGE_REVERSED", refundError: failure.error.slice(0, 500), reversalRefundId: reversal.refundId, reversedAt: new Date() },
    });
    await notifyChargeFailed(pledge, amount, backerLabel, failure.error, true);
  } else {
    await db.creatorFundedRefund.update({
      where: { id: recordId },
      data: { status: "CANCELLED", refundError: failure.error.slice(0, 500) },
    });
  }
  log.warn({ recordId, pledgeId: pledge.id, err: failure.error }, "Processor refund refused; funded refund rolled back");
  return {
    ok: false,
    code: "REFUND_FAILED_REVERSED",
    error: `${processorLabel} refused the refund (${failure.error}).${waived ? "" : " The charge to your card has been reversed."} The backer has not been refunded; try again later or contact support.`,
    httpStatus: 502,
    recordId,
  };
}

// ── Bookkeeping once the backer has their money ──────────────────────────

async function finalizeRefund(
  recordId: string,
  pledge: PledgeForRefund,
  amount: number,
  isPartial: boolean,
  reason: string,
  notifyBacker: boolean,
  reference: string | null,
  impact: { balanceCredit: number; feesRetained: number },
  waived: boolean
) {
  const totalPaid = Number(pledge.amount);
  let flipped = false;
  await db.$transaction(async (tx) => {
    if (!isPartial) {
      const cas = await tx.pledge.updateMany({
        where: { id: pledge.id, status: "COMPLETED", deletedAt: null },
        data: { status: "REFUNDED", lastFailureReason: `Refunded by creator after campaign close: ${reason}`.slice(0, 500) },
      });
      flipped = cas.count > 0;
      if (flipped && pledge.confirmationEmailSent) {
        await tx.project.update({
          where: { id: pledge.projectId },
          data: { backerCount: { decrement: 1 }, currentAmount: { decrement: totalPaid } },
        });
      }
    }
    await tx.fulfillmentActivity.create({
      data: {
        projectId: pledge.projectId,
        type: "REFUND_ISSUED",
        title: isPartial ? "Partial Refund Issued" : "Full Refund Issued",
        description: `$${amount.toFixed(2)} refunded to backer via ${pledge.paymentProcessor}${waived ? "" : ", funded from the creator's protection card"}. Reason: ${reason}`,
        pledgeId: pledge.id,
        metadata: {
          refundAmount: amount,
          totalPaid,
          isPartialRefund: isPartial,
          processor: pledge.paymentProcessor,
          fundedByCreatorCard: !waived,
          creatorFundedRefundId: recordId,
          feesRetained: waived ? 0 : impact.feesRetained,
          reference,
        },
      },
    });
    await tx.creatorFundedRefund.update({
      where: { id: recordId },
      data: {
        status: "COMPLETED",
        refundReference: reference,
        refundedAt: new Date(),
        completedAt: new Date(),
        refundError: null,
        // Admin-owned: nothing was charged, so nothing is credited; the
        // balance shows the refund and is written off like a recoup.
        balanceCredit: waived ? 0 : impact.balanceCredit,
        feesRetained: waived ? 0 : impact.feesRetained,
      },
    });
  });

  if (flipped && pledge.rewardId) {
    await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`;
  }

  const backerLabel = pledge.backerNumber ? `Backer #${pledge.backerNumber}` : pledge.user.name || "a backer";
  const fresh = await db.creatorFundedRefund.findUnique({ where: { id: recordId }, select: { cardBrand: true, cardLastFour: true } });
  const cardLabel = fresh?.cardLastFour ? `${fresh.cardBrand ?? "Card"} •••• ${fresh.cardLastFour}` : null;

  await createNotification({
    userId: pledge.userId,
    type: "PLEDGE_REFUNDED",
    title: isPartial ? "Partial refund issued" : "Refund issued",
    message: `$${amount.toFixed(2)} has been refunded to your original payment method for "${pledge.project.title}".`,
    actionUrl: "/dashboard/backer",
    projectId: pledge.projectId,
  }).catch(() => {});
  if (notifyBacker && pledge.user.email) {
    await sendBackerRefundProcessedEmail({
      email: pledge.user.email,
      backerName: pledge.user.name,
      projectTitle: pledge.project.title,
      amount,
      isPartial,
      reason,
    }).catch((err) => log.warn({ err: String(err) }, "backer refund email failed"));
  }

  if (!waived) {
    await createNotification({
      userId: pledge.project.creatorId,
      type: "CHARGEBACK_RECOUPED",
      title: "Refund sent — charged to your protection card",
      message: `$${amount.toFixed(2)} was charged to your chargeback protection card${cardLabel ? ` (${cardLabel})` : ""} and refunded to ${backerLabel} on "${pledge.project.title}".`,
      actionUrl: "/dashboard",
      projectId: pledge.projectId,
    }).catch(() => {});
    if (pledge.project.creator.email) {
      await sendCreatorFundedRefundChargedEmail({
        email: pledge.project.creator.email,
        creatorName: pledge.project.creator.name || "there",
        projectTitle: pledge.project.title,
        backerLabel,
        amount,
        cardLabel,
        isPartial,
        feesRetained: impact.feesRetained,
      }).catch((err) => log.warn({ err: String(err) }, "funded refund charged email failed"));
    }
  }
  log.info({ recordId, pledgeId: pledge.id, amount, isPartial, reference, waived, ...impact }, "Creator-funded refund completed");
}

// ── Webhook hooks ────────────────────────────────────────────────────────

/**
 * payment.succeeded for a `cfr:` key: a card charge whose synchronous
 * answer we lost. Record it and carry on with the refund step. The lease
 * keeps this from racing a request that is still mid-flight.
 */
export async function continueFundedRefundFromPayment(
  key: string,
  paymentIntentId: string | null | undefined,
  amountCents: number | null | undefined
): Promise<boolean> {
  const recordId = key.slice("cfr:".length);
  const record = await db.creatorFundedRefund.findUnique({ where: { id: recordId } });
  if (!record) return false;
  if (record.status !== "AWAITING_CARD") return true;
  if (amountCents != null && Math.round(Number(record.amount) * 100) !== amountCents) return false;
  await markCharged(recordId, paymentIntentId || null, null);
  runFundedRefund(recordId, record.requestedById).catch((err) =>
    log.error({ err: formatError(err), recordId }, "Resuming funded refund from webhook threw")
  );
  return true;
}

/** True when a DC reconciliation key belongs to a creator-funded refund charge. */
export const isFundedRefundKey = (key: string | null | undefined): key is string => !!key && key.startsWith("cfr:");

// ── Admin resolution ─────────────────────────────────────────────────────

/**
 * The payout impact of this refund measured against the ledger as it stood
 * BEFORE the refund. If a webhook already flipped the pledge REFUNDED (the
 * DC refund.completed hook does, on the first leg of a multi-charge
 * refund), the pledge has left the COMPLETED totals and has to be put back
 * for the "before" picture.
 */
async function impactForRecord(
  pledge: PledgeForRefund,
  record: { amount: unknown; isPartial: boolean }
): Promise<{ balanceCredit: number; feesRetained: number }> {
  const inputs = await loadRefundImpactInputs(pledge.projectId);
  const amount = Number(record.amount);
  if (!inputs) return { balanceCredit: amount, feesRetained: 0 };
  const alreadyOut = !record.isPartial && pledge.status !== "COMPLETED";
  return computeRefundBalanceImpact({
    ...inputs,
    totalRaised: alreadyOut ? r2(inputs.totalRaised + Number(pledge.amount)) : inputs.totalRaised,
    backerCount: alreadyOut ? inputs.backerCount + 1 : inputs.backerCount,
    refundAmount: amount,
    isPartial: record.isPartial,
  });
}

/** Dollars this record has already returned to the backer, from the ledger rows it wrote. */
export async function fundedRefundSentSoFar(recordId: string, pledgeId: string): Promise<number> {
  const rows = await db.divinityCoinTransaction.findMany({
    where: { pledgeId, type: "REFUND", metadata: { contains: recordId } },
    select: { amount: true },
  });
  return r2(rows.reduce((s: number, r: { amount: unknown }) => s + Math.abs(Number(r.amount)), 0));
}

/**
 * A DivinityCoin refund that stopped part-way (one charge refunded, the
 * next refused): send what is still owed to the backer and finish the
 * bookkeeping. The idempotent refund keys make this safe to press twice.
 */
export async function completeFundedRefundRemainder(
  recordId: string,
  adminId: string
): Promise<{ ok: boolean; error?: string; sent?: number }> {
  const record = await db.creatorFundedRefund.findUnique({ where: { id: recordId } });
  if (!record) return { ok: false, error: "Record not found" };
  if (record.status !== "NEEDS_REVIEW" && record.status !== "CHARGED") {
    return { ok: false, error: `Only a record under review can be completed (this one is ${record.status})` };
  }
  if (record.processor !== "DIVINITYCOIN") {
    return { ok: false, error: `Only DivinityCoin refunds can be completed from here; send the ${record.processor} refund by hand, then mark it refunded.` };
  }
  const pledge = await loadPledge(record.pledgeId);
  if (!pledge) return { ok: false, error: "Pledge not found" };
  const waived = isAdminRole(pledge.project.creator.role);
  const amount = Number(record.amount);
  const sentSoFar = await fundedRefundSentSoFar(recordId, pledge.id);
  const remaining = r2(amount - sentSoFar);

  let reference = record.refundReference;
  if (remaining > 0.005) {
    const res = await refundDcPledge({
      pledge: { id: pledge.id, userId: pledge.userId, divinityCoinPaymentId: pledge.divinityCoinPaymentId, metadata: pledge.metadata },
      amountCents: Math.round(remaining * 100),
      reason: record.reason,
      requestedBy: "admin",
      purpose: "creator-funded-refund",
      description: `Refund for pledge on "${pledge.project.title}" — funded by creator's card (remainder)`,
      ledgerMetadata: { fundedByCreatorCard: !waived, creatorFundedRefundId: recordId, projectId: pledge.projectId, completedByAdmin: adminId },
      excludeBalanceCharges: record.isPartial,
    });
    if (!res.success) {
      await db.creatorFundedRefund.update({ where: { id: recordId }, data: { refundError: res.error.slice(0, 500) } });
      return { ok: false, error: res.error };
    }
    reference = [reference, ...res.refunds.map((r) => r.refundId ?? r.paymentIntentId)].filter(Boolean).join(",");
  }

  const impact = await impactForRecord(pledge, record);
  await finalizeRefund(recordId, pledge, amount, record.isPartial, record.reason, record.notifyBacker, reference, impact, waived);
  auditLog({ action: "CREATOR_FUNDED_REFUND", actorId: adminId, targetType: "PROJECT", targetId: pledge.projectId, details: { recordId, completedRemainder: remaining } });
  return { ok: true, sent: remaining };
}

/**
 * An admin checked the processor for a NEEDS_REVIEW record. `refunded`
 * means the backer did get the money: finish the bookkeeping. Otherwise the
 * record is closed; any card charge is for the admin to reverse from the
 * DC dashboard (recorded here as the reason).
 */
export async function resolveFundedRefundReview(
  recordId: string,
  adminId: string,
  refunded: boolean,
  note: string
): Promise<{ ok: boolean; error?: string }> {
  const record = await db.creatorFundedRefund.findUnique({ where: { id: recordId } });
  if (!record) return { ok: false, error: "Record not found" };
  if (record.status !== "NEEDS_REVIEW") return { ok: false, error: `Only a record awaiting review can be resolved (this one is ${record.status})` };
  const pledge = await loadPledge(record.pledgeId);
  if (!pledge) return { ok: false, error: "Pledge not found" };
  const waived = isAdminRole(pledge.project.creator.role);
  if (refunded) {
    const impact = await impactForRecord(pledge, record);
    // finalizeRefund copes with a pledge a webhook already flipped: the
    // status CAS simply finds nothing to do and the totals stay as the
    // webhook left them.
    await finalizeRefund(recordId, pledge, Number(record.amount), record.isPartial, `${record.reason} (resolved by admin: ${note})`, record.notifyBacker, record.refundReference, impact, waived);
  } else {
    await db.creatorFundedRefund.update({
      where: { id: recordId },
      data: { status: "CANCELLED", refundError: `Resolved by admin (not refunded): ${note}`.slice(0, 500) },
    });
  }
  auditLog({ action: "CREATOR_FUNDED_REFUND", actorId: adminId, targetType: "PROJECT", targetId: pledge.projectId, details: { recordId, resolved: refunded ? "refunded" : "not-refunded", note } });
  return { ok: true };
}
