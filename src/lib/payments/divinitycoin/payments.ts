import { db } from "@/lib/db";
import { alertAdmins } from "@/lib/admin-alerts";
import { markRecoupChargedByPayment } from "@/lib/payments/chargeback-recoup";
import { continueFundedRefundFromPayment, isFundedRefundKey } from "@/lib/payments/creator-funded-refund";
import { unwindCountedPledge } from "@/lib/payments/unwind-counted-pledge";
import { releaseAddonSlots } from "@/lib/payments/rewards";
import {
  notifyPledgeReceived,
  notifyBackerPledgeConfirmed,
} from "@/lib/notifications";
import { assignBackerNumber, claimRewardSlot, claimAddonSlots } from "@/lib/payments/rewards";
import { circuitBreaker } from "@/lib/circuit-breaker";
import { metrics } from "@/lib/metrics";
import { getDivinityCoinConfig, paymentsDivinitycoinLogger } from "./config";
import { commitDcPledge } from "./commit-pledge";
// Imported from the modules directly rather than from ./index — the barrel
// re-exports this file, so going through it would close a cycle.
import { MAX_DC_RETRIES } from "./charge-attempts";
import { formatDeclineReason } from "./decline-reasons";
import { confirmBalancePayment } from "@/lib/indiekit/balance-confirm";
import type {
  DivinityCoinWebhookRequest,
  RefundRequestResponse,
  PaymentEventResponse,
} from "./types";

/**
 * Notify DivinityCoin when a refund cannot be processed due to insufficient balance.
 * This allows DivinityCoin to take appropriate action (e.g., flag the account,
 * contact the user, or handle the refund differently).
 */
async function notifyDivinityCoinRefundFailed(
  refundId: string,
  platformUserId: string,
  requestedAmount: number,
  availableBalance: number,
  originalCardCode?: string,
  originalTransactionId?: string
): Promise<void> {
  try {
    const config = await getDivinityCoinConfig();

    const response = await circuitBreaker.execute("divinitycoin", () =>
      fetch(`${config.baseUrl}/webhooks/refund-failed`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${config.apiKey}`,
          "X-Partner-ID": config.partnerId,
        },
        body: JSON.stringify({
          refundId,
          platformUserId,
          originalCardCode: originalCardCode ? `${originalCardCode.substring(0, 4)}****` : null,
          originalTransactionId,
          requestedAmount,
          availableBalance,
          shortfall: requestedAmount - availableBalance,
          timestamp: new Date().toISOString(),
          platform: "indiecrowdfund",
        }),
      })
    );

    if (!response.ok) {
      paymentsDivinitycoinLogger.warn(`[DivinityCoin] Failed to notify about refund failure. ` +
        `Status: ${response.status}`);
    } else {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Successfully notified about refund failure: ${refundId}`);
    }
  } catch (error) {
    // Don't throw - this is a best-effort notification
    paymentsDivinitycoinLogger.warn({ data: error }, `[DivinityCoin] Error notifying about refund failure:`);
  }
}

/**
 * Safely extract a string identifier from a webhook field that may be:
 * - a string (return as-is)
 * - an object with an `id` field (return the id)
 * - an object without `id` (return JSON stringified)
 * - null/undefined (return undefined)
 */
export function extractId(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.id === "string") return obj.id;
    // Return first string-valued field as fallback
    for (const key of Object.keys(obj)) {
      if (typeof obj[key] === "string") return obj[key];
    }
  }
  return String(value);
}

/**
 * Safely serialize a webhook field for logging/metadata.
 * Objects get JSON stringified, strings pass through.
 */
export function serializeField(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    try { return JSON.stringify(value); } catch { return "[unserializable]"; }
  }
  return String(value);
}

/**
 * Handle refund.request webhook event
 * DivinityCoin calls this when they need to refund coins from a user's balance.
 *
 * Since DivinityCoin doesn't know our user IDs, we trace the user by looking up
 * the original redemption using either:
 * - originalCardCode: The card code that was redeemed
 * - originalTransactionId: DivinityCoin's transaction ID from when the card was redeemed
 *
 * We then check if the user has sufficient balance before allowing the refund.
 */
export async function handleRefundRequest(
  refundId: string,
  amount: number,
  originalCardCode?: string,
  originalTransactionId?: string,
  reason?: string
): Promise<RefundRequestResponse> {
  paymentsDivinitycoinLogger.info(`[DivinityCoin] Refund request: ${refundId}, amount: ${amount}, ` +
    `cardCode: ${originalCardCode ? originalCardCode.substring(0, 4) + '****' : 'N/A'}, ` +
    `txnId: ${originalTransactionId || 'N/A'}`);

  // Validate amount
  if (!amount || amount <= 0) {
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] Invalid refund amount: ${amount}`);
    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance: 0,
      newBalance: 0,
      error: "Invalid refund amount",
      errorCode: "INVALID_AMOUNT",
    };
  }

  // Must have at least one identifier to trace the redemption
  if (!originalCardCode && !originalTransactionId) {
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] No identifier provided to trace redemption`);
    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance: 0,
      newBalance: 0,
      error: "Either originalCardCode or originalTransactionId is required to identify the redemption",
      errorCode: "REDEMPTION_NOT_FOUND",
    };
  }

  // Try to find the user who redeemed this card
  let userId: string | null = null;
  let redemptionInfo: { code: string; amount: number; redeemedAt: Date } | null = null;

  // Method 1: Look up by card code in DivinityCoinRedemption table
  if (originalCardCode) {
    const cleanCode = originalCardCode.replace(/[-\s]/g, "").toUpperCase();
    const redemption = await db.divinityCoinRedemption.findUnique({
      where: { code: cleanCode },
      select: {
        userId: true,
        code: true,
        amount: true,
        redeemedAt: true,
      },
    });

    if (redemption) {
      userId = redemption.userId;
      redemptionInfo = {
        code: redemption.code,
        amount: Number(redemption.amount),
        redeemedAt: redemption.redeemedAt,
      };
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Found user ${userId} via card code lookup`);
    }
  }

  // Method 2: If not found by code, try looking up by external transaction ID in metadata
  if (!userId && originalTransactionId) {
    const transaction = await db.divinityCoinTransaction.findFirst({
      where: {
        type: "REDEMPTION",
        metadata: {
          contains: originalTransactionId,
        },
      },
      select: {
        userId: true,
        amount: true,
        createdAt: true,
        metadata: true,
      },
    });

    if (transaction) {
      userId = transaction.userId;

      // Try to extract code from metadata
      let codeInfo = "unknown";
      try {
        const metadata = JSON.parse(transaction.metadata || "{}");
        if (metadata.codePrefix && metadata.codeSuffix) {
          codeInfo = `${metadata.codePrefix}****${metadata.codeSuffix}`;
        } else if (metadata.codePrefix) {
          codeInfo = `${metadata.codePrefix}****`;
        }
      } catch {
        // Ignore parse errors
      }

      redemptionInfo = {
        code: codeInfo,
        amount: Number(transaction.amount),
        redeemedAt: transaction.createdAt,
      };
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Found user ${userId} via transaction ID lookup`);
    }
  }

  // If we couldn't find the user, return error
  if (!userId) {
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] Could not find redemption for refund. ` +
      `cardCode: ${originalCardCode || 'N/A'}, txnId: ${originalTransactionId || 'N/A'}`);
    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance: 0,
      newBalance: 0,
      error: "Could not find the original redemption. The card code or transaction ID may be invalid.",
      errorCode: "REDEMPTION_NOT_FOUND",
    };
  }

  // Get the user's current balance
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      divinityCoinBalance: true,
      email: true,
    },
  });

  if (!user) {
    // This shouldn't happen if we found a redemption, but handle it anyway
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] User ${userId} not found (but redemption exists)`);
    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance: 0,
      newBalance: 0,
      userId,
      error: `User account not found`,
      errorCode: "USER_NOT_FOUND",
    };
  }

  const previousBalance = Number(user.divinityCoinBalance || 0);

  // Check if this refund was already processed (idempotency check)
  const existingRefund = await db.divinityCoinTransaction.findFirst({
    where: {
      metadata: {
        contains: refundId,
      },
      type: "REFUND_DEDUCTION",
    },
  });

  if (existingRefund) {
    paymentsDivinitycoinLogger.info(`[DivinityCoin] Refund ${refundId} already processed`);
    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance,
      newBalance: previousBalance,
      userId,
      error: "Refund already processed",
      errorCode: "ALREADY_PROCESSED",
    };
  }

  // Check if user has sufficient balance
  if (previousBalance < amount) {
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] Insufficient balance for refund. ` +
      `User ${userId} has ${previousBalance}, needs ${amount}`);

    // Notify DivinityCoin about insufficient balance via callback (if configured)
    await notifyDivinityCoinRefundFailed(refundId, userId, amount, previousBalance, originalCardCode, originalTransactionId);

    return {
      success: false,
      refundId,
      amountDeducted: 0,
      previousBalance,
      newBalance: previousBalance,
      userId,
      error: `Insufficient balance. User has ${previousBalance} DivinityCoin, refund requires ${amount}`,
      errorCode: "INSUFFICIENT_BALANCE",
    };
  }

  // Process the refund inside a transaction that (1) locks the user
  // row with FOR UPDATE, (2) re-reads the current balance, (3) uses
  // an atomic decrement on divinityCoinBalance. Without this lock
  // two concurrent refunds would both read the same stale balance
  // and both write the same newBalance — losing one deduction.
  let newBalance = previousBalance;

  try {
    await db.$transaction(async (tx) => {
      // Lock the user row and re-read the balance inside the lock
      await tx.$executeRaw`SELECT id FROM "User" WHERE id = ${userId!} FOR UPDATE`;
      const fresh = await tx.user.findUnique({
        where: { id: userId! },
        select: { divinityCoinBalance: true },
      });
      const freshBalance = Number(fresh?.divinityCoinBalance || 0);

      // Re-verify sufficient balance inside the lock
      if (freshBalance < amount) {
        throw new Error(`INSUFFICIENT_BALANCE_AT_REFUND:${freshBalance}`);
      }

      // Atomic decrement via Prisma's decrement operator (translates
      // to SQL `UPDATE ... SET balance = balance - $1`)
      const updated = await tx.user.update({
        where: { id: userId! },
        data: { divinityCoinBalance: { decrement: amount } },
        select: { divinityCoinBalance: true },
      });
      newBalance = Number(updated.divinityCoinBalance);

      // Create transaction record for audit
      await tx.divinityCoinTransaction.create({
        data: {
          userId: userId!,
          amount: -amount,
          type: "REFUND_DEDUCTION",
          description: reason || `DivinityCoin refund processed (Ref: ${refundId})`,
          metadata: JSON.stringify({
            refundId,
            originalCardCode: originalCardCode ? `${originalCardCode.substring(0, 4)}****` : null,
            originalTransactionId,
            originalRedemption: redemptionInfo,
            reason,
            previousBalance: freshBalance,
            newBalance,
            processedAt: new Date().toISOString(),
            source: "divinitycoin_webhook",
          }),
        },
      });
    });

    paymentsDivinitycoinLogger.info(`[DivinityCoin] Refund ${refundId} processed successfully. ` +
      `User ${userId}: ${previousBalance} -> ${newBalance}`);

    return {
      success: true,
      refundId,
      amountDeducted: amount,
      previousBalance,
      newBalance,
      userId,
    };
  } catch (error) {
    // Surface insufficient-balance-at-refund as a clean response
    // instead of a thrown exception.
    if (error instanceof Error && error.message.startsWith("INSUFFICIENT_BALANCE_AT_REFUND:")) {
      const freshBalance = Number(error.message.split(":")[1] || 0);
      paymentsDivinitycoinLogger.warn(`[DivinityCoin] Refund ${refundId} blocked by concurrent deduction — fresh balance ${freshBalance} < required ${amount}`);
      await notifyDivinityCoinRefundFailed(refundId, userId, amount, freshBalance, originalCardCode, originalTransactionId);
      return {
        success: false,
        refundId,
        amountDeducted: 0,
        previousBalance: freshBalance,
        newBalance: freshBalance,
        userId,
        error: `Insufficient balance. User has ${freshBalance} DivinityCoin, refund requires ${amount}`,
        errorCode: "INSUFFICIENT_BALANCE",
      };
    }
    paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error processing refund ${refundId}:`);
    throw error;
  }
}

/**
 * Handle payment.succeeded for marketplace purchases
 * Confirms the purchase, increments purchase count, and delivers the book.
 */
/**
 * purchaseId is DC's idempotency key for create-payment-intent, so pledge
 * flows that need a unique key per attempt send one too: balance_ (pay
 * link), modify_ (order edit upcharge), addon_ (survey add-ons). Only a
 * purchaseId without those prefixes is a marketplace purchase.
 */
function isMarketplacePurchaseId(purchaseId: string): boolean {
  return !/^(balance_|modify_|addon_)/.test(purchaseId);
}

async function handleMarketplacePaymentSucceeded(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>,
  purchaseId: string
): Promise<PaymentEventResponse> {
  // DC uses varying field names — check all known variants (hold/giftCard may be objects)
  const paymentId = data.paymentId || (data.payment_id as string | undefined)
    || (data.paymentIntentId as string | undefined);
  const holdId = data.holdId || (data.hold_id as string | undefined)
    || extractId(data.hold);
  const giftCardCode = data.giftCardCode || (data.gift_card_code as string | undefined)
    || extractId(data.giftCard);
  const stripePI = data.stripePaymentIntentId || (data.stripe_payment_intent_id as string | undefined)
    || (data.paymentIntentId as string | undefined);

  paymentsDivinitycoinLogger.info(`[DivinityCoin] Marketplace payment succeeded: purchase=${purchaseId}, payment=${paymentId || stripePI || "none"}`);

  try {
    const purchase = await db.marketplacePurchase.findUnique({
      where: { id: purchaseId },
      select: { id: true, status: true, bookId: true, buyerId: true, amount: true },
    });

    if (!purchase) {
      return { success: false, error: `Purchase ${purchaseId} not found` };
    }

    if (purchase.status !== "PENDING") {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Purchase ${purchaseId} already ${purchase.status}, skipping`);
      return { success: true, message: `Purchase already ${purchase.status}` };
    }

    // CAS on status PENDING → COMPLETED before any side effects.
    // Without this, two concurrent DC webhook deliveries (at-least-once
    // semantics) would both pass the findUnique "PENDING" check, both
    // flip status, both increment book.purchaseCount, and both create
    // DivinityCoinTransaction rows for the same purchase.
    const completeCas = await db.marketplacePurchase.updateMany({
      where: { id: purchaseId, status: "PENDING" },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        deliveredAt: new Date(),
        divinityCoinPaymentId: paymentId || stripePI || holdId || null,
      },
    });
    if (completeCas.count === 0) {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Purchase ${purchaseId} already processed by concurrent webhook, skipping side effects`);
      return { success: true, message: "Purchase already completed" };
    }

    await db.$transaction(async (tx) => {
      // Increment purchase count on the book (side effect only fires
      // for the webhook delivery that won the CAS above).
      await tx.marketplaceBook.update({
        where: { id: purchase.bookId },
        data: {
          purchaseCount: { increment: 1 },
        },
      });

      // Record the transaction
      await tx.divinityCoinTransaction.create({
        data: {
          userId: purchase.buyerId,
          amount: Number(purchase.amount),
          type: "PAYMENT",
          description: `Marketplace purchase via DivinityCoin`,
          metadata: JSON.stringify({
            purchaseId,
            bookId: purchase.bookId,
            paymentId,
            holdId,
            giftCardCode: giftCardCode ? `${String(giftCardCode).substring(0, 4)}****` : null,
            stripePaymentIntentId: stripePI || null,
            holdRaw: serializeField(data.hold),
            paymentMethod: serializeField(data.paymentMethod),
            processedAt: new Date().toISOString(),
            source: "divinitycoin_webhook",
          }),
        },
      });
    });

    paymentsDivinitycoinLogger.info(`[DivinityCoin] Purchase ${purchaseId} marked as COMPLETED via payment webhook`);
    return { success: true, message: "Purchase completed" };
  } catch (error) {
    paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling payment.succeeded for purchase ${purchaseId}:`);
    throw error;
  }
}

/**
 * Handle payment.succeeded webhook event
 * DivinityCoin calls this when a payment (via their Stripe) has succeeded.
 * This confirms the pledge or marketplace purchase and marks it as completed.
 */
export async function handlePaymentSucceeded(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  // DC uses varying field names — check all known variants
  const pledgeId = data.pledgeId || (data.pledge_id as string | undefined);
  const paymentId = data.paymentId || (data.payment_id as string | undefined)
    || (data.paymentIntentId as string | undefined); // DC sends this
  // DC sends "hold" as an object { id, amount, ... }, not a string
  const holdId = data.holdId || (data.hold_id as string | undefined)
    || extractId(data.hold);
  const giftCardCode = data.giftCardCode || (data.gift_card_code as string | undefined)
    || extractId(data.giftCard); // DC sends "giftCard" — may be string or object
  const purchaseId = (data.purchaseId || data.purchase_id) as string | undefined;
  const stripePI = data.stripePaymentIntentId || (data.stripe_payment_intent_id as string | undefined)
    || (data.paymentIntentId as string | undefined); // DC uses paymentIntentId for Stripe PI
  // DC sends "paymentMethod" as an object { type, card, ... }, not a string
  const paymentMethodStr = serializeField(data.paymentMethod);

  // Log full payload keys for debugging when no payment reference was resolved
  if (!paymentId && !holdId && !stripePI) {
    paymentsDivinitycoinLogger.warn(`[DivinityCoin] Webhook payload missing payment references. Keys received: ${Object.keys(data).join(", ")}`);
  }

  // A balance / shipping payment made through /pay/balance. It is created
  // with purchaseId "balance_<token>" and metadata.balancePayment, and
  // belongs to an already-COMPLETED pledge. It used to fall into the
  // marketplace branch below ("Purchase not found") and was dropped; the
  // backer had paid and IndieKit kept showing the balance as owed.
  const webhookMeta = (data as Record<string, unknown>).metadata;
  const isBalancePayment =
    (typeof purchaseId === "string" && purchaseId.startsWith("balance_")) ||
    (!!webhookMeta && typeof webhookMeta === "object" && (webhookMeta as Record<string, unknown>).balancePayment === true);
  if (isBalancePayment && pledgeId) {
    const r = await confirmBalancePayment({ pledgeId, source: "dc-webhook", webhookIntentId: stripePI || paymentId || null });
    paymentsDivinitycoinLogger.info({ pledgeId, status: r.status, amount: r.amount }, "[DivinityCoin] Balance payment webhook");
    return r.status === "error" ? { success: false, error: r.error || "Balance confirmation failed" } : { success: true, message: `Balance payment ${r.status}` };
  }

  // Pledge upcharges (order edits, survey add-ons) now carry a per-attempt
  // purchaseId so DC does not dedupe them against each other. They are
  // pledge events, not marketplace purchases; fall through to the pledge
  // handling below, where the `upcharge` type records the transaction.
  // Handle marketplace purchase if purchaseId is provided
  if (purchaseId && isMarketplacePurchaseId(purchaseId)) {
    return handleMarketplacePaymentSucceeded(data, purchaseId);
  }

  if (!pledgeId) {
    return { success: false, error: "pledgeId or purchaseId is required" };
  }

  // Overpayment recoups carry a `recoup:<id>` key instead of a pledge id.
  if (pledgeId.startsWith("recoup:")) {
    const matched = await markRecoupChargedByPayment(
      pledgeId,
      stripePI || paymentId,
      data.amount != null ? Number(data.amount) : null
    ).catch(() => false);
    return { success: true, message: matched ? "Overpayment recoup confirmed" : "Recoup already settled" };
  }

  // A creator's card charged to fund a post-close refund carries a `cfr:<id>`
  // key. If we lost the synchronous answer, this is where the refund resumes.
  if (isFundedRefundKey(pledgeId)) {
    const matched = await continueFundedRefundFromPayment(
      pledgeId,
      stripePI || paymentId,
      data.amount != null ? Number(data.amount) : null
    ).catch(() => false);
    return { success: true, message: matched ? "Creator-funded refund charge recorded" : "Creator-funded refund charge did not match" };
  }

  // Use best available payment reference
  const paymentRef = paymentId || stripePI || "none";
  paymentsDivinitycoinLogger.info(`[DivinityCoin] Payment succeeded: pledge=${pledgeId}, payment=${paymentRef}${holdId ? `, hold=${holdId}` : ""}${paymentMethodStr ? `, method=${paymentMethodStr}` : ""}`);

  try {
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId , deletedAt: null },
      select: {
        id: true, status: true, projectId: true, amount: true, userId: true, metadata: true,
        rewardId: true,
        project: { select: { creatorId: true } },
        user: { select: { name: true } },
      },
    });

    if (!pledge) {
      return { success: false, error: `Pledge ${pledgeId} not found` };
    }

    const paymentType = data.type as string | undefined;

    // Handle upcharge payments for COMPLETED pledges (pledge modification or add-items)
    if (pledge.status === "COMPLETED" && paymentType === "upcharge") {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Upcharge payment for COMPLETED pledge ${pledgeId}`);

      const metadata = (typeof pledge.metadata === "object" && pledge.metadata !== null)
        ? pledge.metadata as Record<string, unknown>
        : {};

      // Record the upcharge transaction (actual modification is applied via confirm-modify/confirm-add-items)
      await db.divinityCoinTransaction.create({
        data: {
          userId: pledge.userId,
          pledgeId: pledge.id,
          amount: data.amount ? Number(data.amount) / 100 : 0, // DC sends cents
          type: "PAYMENT",
          description: `Upcharge payment for pledge modification via DivinityCoin`,
          metadata: JSON.stringify({
            paymentId: paymentId || null,
            holdId: holdId || null,
            type: "upcharge",
            originalPaymentId: data.originalPaymentId || null,
            giftCardCode: giftCardCode ? `${String(giftCardCode).substring(0, 4)}****` : null,
            stripePaymentIntentId: stripePI || null,
            paymentMethod: paymentMethodStr || null,
            holdRaw: serializeField(data.hold),
            hasPendingModification: !!metadata.pendingModification,
            hasPendingAdditionalItems: !!metadata.pendingAdditionalItems,
            processedAt: new Date().toISOString(),
            source: "divinitycoin_webhook",
          }),
        },
      });

      paymentsDivinitycoinLogger.info(`[DivinityCoin] Upcharge payment recorded for pledge ${pledgeId}`);
      return { success: true, message: "Upcharge payment recorded" };
    }

    // A successful payment against a CHARGEBACK pledge is the creator's
    // recoup charge (chargeDcSavedPaymentMethod keys charges by pledgeId).
    // Confirm the recoup row in case the synchronous response was lost.
    if (pledge.status === "CHARGEBACK") {
      const matched = await markRecoupChargedByPayment(
        pledge.id,
        stripePI || paymentId,
        data.amount != null ? Number(data.amount) : null
      ).catch(() => false);
      return { success: true, message: matched ? "Chargeback recoup confirmed" : "Pledge already CHARGEBACK" };
    }

    // Only process initial payments if the pledge is still open. FAILED
    // counts as open: a hosted-checkout backer whose first card declined
    // and who then paid with another card inside the same DC session
    // produced payment.failed (we flipped to FAILED) and then
    // payment.succeeded — which this gate used to throw away. The money
    // was captured at DC and the backer saw "Payment complete" while the
    // pledge here said failed. DC is the authority on whether it was paid.
    if (pledge.status !== "PENDING" && pledge.status !== "FAILED") {
      // The intent the pay page opened for this pledge's balance, arriving
      // without the balance markers (older DC payload shapes).
      const metaBal = (typeof pledge.metadata === "object" && pledge.metadata !== null ? (pledge.metadata as Record<string, unknown>) : {}).balanceDivinityCoinPaymentId;
      const incoming = stripePI || paymentId;
      if (pledge.status === "COMPLETED" && typeof metaBal === "string" && incoming && metaBal === incoming) {
        const r = await confirmBalancePayment({ pledgeId, source: "dc-webhook", webhookIntentId: incoming });
        return { success: r.status !== "error", message: `Balance payment ${r.status}` };
      }
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Pledge ${pledgeId} already ${pledge.status}, skipping`);
      return { success: true, message: `Pledge already ${pledge.status}` };
    }
    if (pledge.status === "FAILED") {
      paymentsDivinitycoinLogger.warn(
        { pledgeId, paymentId: paymentId || stripePI },
        "[DivinityCoin] payment.succeeded on a FAILED pledge — late success, committing"
      );
    }

    // CAS on status PENDING/FAILED → COMPLETED before creating the
    // DivinityCoinTransaction record. Without this, DC's at-least-once
    // webhook delivery could fire this handler twice for the same
    // payment and create duplicate transaction records + double-charge
    // the chargedImmediately flag (the stats increment is already
    // separately CAS-guarded via confirmationEmailSent below).
    const pledgeCompleteCas = await db.pledge.updateMany({
      where: { id: pledgeId, status: { in: ["PENDING", "FAILED"] }, deletedAt: null },
      data: {
        status: "COMPLETED",
        divinityCoinPaymentId: paymentId || stripePI || holdId || null,
        chargedImmediately: true,
      },
    });
    if (pledgeCompleteCas.count === 0) {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Pledge ${pledgeId} already processed by concurrent webhook, skipping transaction record`);
      return { success: true, message: "Pledge already completed" };
    }

    // Record the transaction — only fires for the webhook delivery
    // that actually flipped the pledge status above.
    await db.divinityCoinTransaction.create({
      data: {
        userId: pledge.userId,
        pledgeId: pledge.id,
        amount: Number(pledge.amount),
        type: "PAYMENT",
        description: `Payment for pledge via DivinityCoin`,
        metadata: JSON.stringify({
          paymentId: paymentId || null,
          holdId: holdId || null,
          giftCardCode: giftCardCode ? `${String(giftCardCode).substring(0, 4)}****` : null,
          stripePaymentIntentId: stripePI || null,
          paymentMethod: paymentMethodStr || null,
          holdRaw: serializeField(data.hold),
          processedAt: new Date().toISOString(),
          source: "divinitycoin_webhook",
        }),
      },
    });

    paymentsDivinitycoinLogger.info(`[DivinityCoin] Pledge ${pledgeId} marked as COMPLETED via payment webhook`);

    // Atomically claim the right to update project stats using confirmationEmailSent.
    // This prevents double-counting between this webhook and the /confirm endpoint.
    // Both the flag set and the stats increment are in the same transaction so that
    // if the stats update fails, the flag rolls back and a retry can try again.
    const statsClaimResult = await db.$transaction(async (tx) => {
      const claimResult = await tx.pledge.updateMany({
        where: { id: pledgeId, confirmationEmailSent: false },
        data: { confirmationEmailSent: true },
      });
      if (claimResult.count > 0) {
        await tx.project.update({
          where: { id: pledge.projectId },
          data: {
            currentAmount: { increment: Number(pledge.amount) },
            backerCount: { increment: 1 },
          },
        });
      }
      return claimResult;
    });

    if (statsClaimResult.count > 0) {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Updated project stats for pledge ${pledgeId}: +$${pledge.amount}`);
      // Claim reward slot to prevent overselling (parallel to Stripe/PayPal)
      if (pledge.rewardId) {
        try {
          const claimed = await claimRewardSlot(pledge.rewardId);
          if (!claimed) {
            paymentsDivinitycoinLogger.warn(`[DivinityCoin] Reward ${pledge.rewardId} sold out for pledge ${pledgeId}`);
          }
        } catch (rewardErr) {
          paymentsDivinitycoinLogger.error({ err: rewardErr }, `[DivinityCoin] Failed to claim reward slot for pledge ${pledgeId}`);
        }
      }

      // Claim addon slots (prevents overselling limited addons)
      try {
        const pledgeAddons = await db.pledgeAddon.findMany({
          where: { pledgeId },
          select: { addonId: true, quantity: true },
        });
        if (pledgeAddons.length > 0) {
          const claimed = await claimAddonSlots(pledgeAddons.map((a: { addonId: string; quantity: number }) => ({ id: a.addonId, quantity: a.quantity })));
          if (!claimed) {
            paymentsDivinitycoinLogger.warn(`[DivinityCoin] One or more addons sold out for pledge ${pledgeId}`);
          }
        }
      } catch (addonErr) {
        paymentsDivinitycoinLogger.error({ err: addonErr }, `[DivinityCoin] Failed to claim addon slots for pledge ${pledgeId}`);
      }
      // Notify the project team. Inside the CAS block on purpose: /confirm
      // notifies from the same claim, so a pledge that goes through both
      // /confirm and this webhook — the normal case for an immediate charge —
      // produced two "New Pledge!" notifications per recipient. Whichever path
      // wins confirmationEmailSent owns the money AND the notification.
      try {
        await notifyPledgeReceived(
          pledge.projectId,
          pledge.project.creatorId,
          pledge.user?.name || "A backer",
          Number(pledge.amount)
        );
      } catch (notifyError) {
        paymentsDivinitycoinLogger.error({ err: notifyError }, `[DivinityCoin] Failed to notify creator for pledge ${pledgeId}:`);
      }
    } else {
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Stats already updated by /confirm for pledge ${pledgeId}, skipping stat update and notification`);
    }

    // Assign backer number before sending confirmation email
    try {
      const backerNum = await assignBackerNumber(pledge.projectId, pledgeId);
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Assigned backer number #${backerNum} to pledge ${pledgeId}`);
    } catch (bnError) {
      paymentsDivinitycoinLogger.error({ err: bnError }, `[DivinityCoin] Failed to assign backer number for pledge ${pledgeId}:`);
    }

    // Send confirmation email to backer (non-blocking)
    try {
      await notifyBackerPledgeConfirmed(pledge.id, true);
    } catch (emailError) {
      paymentsDivinitycoinLogger.error({ err: emailError }, `[DivinityCoin] Failed to send confirmation email for pledge ${pledgeId}:`);
    }

    return { success: true, message: "Pledge completed" };
  } catch (error) {
    paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling payment.succeeded for pledge ${pledgeId}:`);
    throw error;
  }
}

/**
 * Handle payment.failed webhook event
 * DivinityCoin calls this when a payment fails (e.g. card declined).
 */
export async function handlePaymentFailed(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const { pledgeId, paymentId } = data;
  // DC's current schema sends the decline message in `error`; the older
  // payload (and our own webhook docs) used `reason`. Accept either so
  // we don't silently lose the failure reason.
  const reason = data.error || data.reason;
  const purchaseId = data.purchaseId as string | undefined;

  // DC now says when the failed intent is an abandoned sibling of one that
  // was already paid. That is information, not a failure — and if we
  // somehow missed the success, the paid intent id lets us commit it now.
  const extra = data as Record<string, unknown>;
  if (extra.pledgeAlreadyPaid === true && pledgeId) {
    const paidIntent = typeof extra.paidPaymentIntentId === "string" ? extra.paidPaymentIntentId : null;
    paymentsDivinitycoinLogger.info(
      { pledgeId, failedPaymentId: paymentId ?? null, paidIntent },
      "[DivinityCoin] payment.failed for an abandoned sibling of a paid pledge — ignoring the failure"
    );
    if (paidIntent) {
      const current = await db.pledge.findFirst({ where: { id: pledgeId, deletedAt: null }, select: { status: true } });
      if (current && current.status !== "COMPLETED") {
        return handlePaymentSucceeded({ ...data, paymentId: paidIntent, paymentIntentId: paidIntent });
      }
    }
    return { success: true, message: "Abandoned sibling intent; pledge already paid" };
  }

  // Handle marketplace purchase failure
  if (purchaseId && isMarketplacePurchaseId(purchaseId)) {
    paymentsDivinitycoinLogger.info(`[DivinityCoin] Marketplace payment failed: purchase=${purchaseId}, payment=${paymentId}, reason=${reason}`);

    try {
      const purchase = await db.marketplacePurchase.findUnique({
        where: { id: purchaseId },
        select: { id: true, status: true },
      });

      if (!purchase) {
        return { success: false, error: `Purchase ${purchaseId} not found` };
      }

      if (purchase.status !== "PENDING") {
        return { success: true, message: `Purchase already ${purchase.status}` };
      }

      // CAS for idempotent webhook retries
      await db.marketplacePurchase.updateMany({
        where: { id: purchaseId, status: "PENDING" },
        data: { status: "FAILED" },
      });

      paymentsDivinitycoinLogger.info(`[DivinityCoin] Purchase ${purchaseId} marked as FAILED`);
      return { success: true, message: "Purchase marked as failed" };
    } catch (error) {
      paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling payment.failed for purchase ${purchaseId}:`);
      throw error;
    }
  }

  if (!pledgeId) {
    return { success: false, error: "pledgeId or purchaseId is required" };
  }

  paymentsDivinitycoinLogger.info(`[DivinityCoin] Payment failed: pledge=${pledgeId}, payment=${paymentId}, reason=${reason}`);

  try {
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId , deletedAt: null },
      select: {
        id: true,
        status: true,
        retryCount: true,
        divinityCoinPaymentMethodId: true,
        projectId: true,
        amount: true,
        rewardId: true,
        confirmationEmailSent: true,
      },
    });

    if (!pledge) {
      return { success: false, error: `Pledge ${pledgeId} not found` };
    }

    if (pledge.status !== "PENDING") {
      return { success: true, message: `Pledge already ${pledge.status}` };
    }

    // A saved-card pledge that has not exhausted its retries belongs to the
    // funded-campaigns cron, and the cron alone decides when it is dead.
    //
    // DC's 2026-09 release began firing payment.failed on real card declines.
    // The cron's own charge produces exactly such a decline, so this webhook
    // now lands on every rung of the backoff ladder — and the old code here
    // flipped PENDING to FAILED on the first one, cutting a 5-attempt ladder
    // (1h, 6h, 24h, 72h, 168h) off after attempt one. An insufficient_funds
    // that would have cleared on payday instead became a permanently dead
    // pledge, with the nextRetryAt the cron had just written left orphaned on
    // a row nothing would ever look at again.
    //
    // The same guard is right for the other population that reaches here with
    // a saved card: a backer declining in the browser. usePledge holds
    // currentPledgeId and refuses to create a second pledge, so their retry
    // with a different card lands on this very row — marking it FAILED
    // underneath them would break a payment they are actively completing.
    //
    // Record the reason so the backer and the admin transaction view see why
    // the attempt failed, but leave status and the retry schedule alone.
    const underRetryLadder =
      !!pledge.divinityCoinPaymentMethodId &&
      (pledge.retryCount ?? 0) < MAX_DC_RETRIES;

    if (underRetryLadder) {
      await db.pledge.updateMany({
        where: { id: pledgeId, status: "PENDING", deletedAt: null },
        data: {
          lastFailureReason: formatDeclineReason({
            declineCode: data.declineCode,
            code: data.code,
            fallbackError: reason,
          }),
        },
      });
      paymentsDivinitycoinLogger.info(
        {
          pledgeId,
          retryCount: pledge.retryCount ?? 0,
          declineCode: data.declineCode ?? null,
        },
        "[DivinityCoin] payment.failed on a pledge still under the retry ladder; reason recorded, status left PENDING for the cron"
      );
      return {
        success: true,
        message: "Decline recorded; pledge remains scheduled for retry",
      };
    }

    // A hosted-checkout pledge: the backer is still on DC's page and can
    // retry with another card inside the same session. A single declined
    // attempt is not the end of the session — checkout.failed / expired
    // is. Flipping FAILED here on the first decline is how a pledge ended
    // up "failed" with $55 captured on the retry.
    if (pledge.divinityCoinCheckoutSessionId && !pledge.divinityCoinPaymentMethodId) {
      await db.pledge.updateMany({
        where: { id: pledgeId, status: "PENDING", deletedAt: null },
        data: {
          lastFailureReason: formatDeclineReason({
            declineCode: data.declineCode,
            code: data.code,
            fallbackError: reason,
          }),
        },
      });
      paymentsDivinitycoinLogger.info(
        { pledgeId, sessionId: pledge.divinityCoinCheckoutSessionId },
        "[DivinityCoin] payment.failed inside an open hosted checkout; reason recorded, status left PENDING for the session outcome"
      );
      return { success: true, message: "Decline recorded; checkout session still open" };
    }
    // CAS for idempotent webhook retries
    const failCas = await db.pledge.updateMany({
      where: { id: pledgeId, status: "PENDING", deletedAt: null },
      data: {
        status: "FAILED",
        lastFailureReason: reason || "Payment failed via DivinityCoin",
      },
    });
    // A counted pledge (confirmationEmailSent) going terminal must come
    // back out of the campaign totals, same as every cancel path.
    if (failCas.count > 0) {
      await unwindCountedPledge(pledge);
    }

    paymentsDivinitycoinLogger.info(`[DivinityCoin] Pledge ${pledgeId} marked as FAILED`);
    return { success: true, message: "Pledge marked as failed" };
  } catch (error) {
    paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling payment.failed for pledge ${pledgeId}:`);
    throw error;
  }
}

/**
 * Handle payment.requires_action webhook event.
 *
 * SCA / 3DS backstop. DC fires this when an off-session
 * charge-saved-payment-method PaymentIntent enters requires_action
 * server-side AND we may have missed the synchronous response (server
 * crash, network blip, etc.). Includes the clientSecret so we could
 * mount a recovery surface — but in Phase 1 we just persist the
 * recovery context on the pledge so an admin / future recovery flow
 * can pick it up. Phase 4 hooks this into a hosted-checkout
 * recovery redirect.
 *
 * Idempotent: dedupes on pledge.metadata.dcRequiresAction. Multiple
 * deliveries of the same event don't re-stamp the field or re-email
 * the backer.
 */
export async function handlePaymentRequiresAction(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const pledgeId = data.pledgeId || (data.pledge_id as string | undefined);
  const paymentIntentId = data.paymentIntentId
    || (data.stripePaymentIntentId as string | undefined)
    || (data.paymentId as string | undefined);
  const clientSecret = data.clientSecret;
  const nextActionType = (data.nextActionType ?? null) as string | null;
  const upchargeOrInitial = (data.type ?? "initial") as string;

  paymentsDivinitycoinLogger.warn(
    {
      pledgeId,
      paymentIntentId,
      nextActionType,
      type: upchargeOrInitial,
      hasClientSecret: !!clientSecret,
    },
    "[DivinityCoin] payment.requires_action received — SCA challenge needed"
  );

  // Find the pledge. The event carries pledgeId on charge-saved-payment-method
  // calls (we set it as the idempotency key); fall back to lookup-by-pi
  // for hosted-checkout sessions or any payload that omits pledgeId.
  let pledge: { id: string; status: string; metadata: unknown } | null = null;
  if (pledgeId) {
    pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      select: { id: true, status: true, metadata: true },
    });
  }
  if (!pledge && paymentIntentId) {
    pledge = await db.pledge.findFirst({
      where: { divinityCoinPaymentId: paymentIntentId, deletedAt: null },
      select: { id: true, status: true, metadata: true },
    });
  }

  if (!pledge) {
    paymentsDivinitycoinLogger.info(
      { pledgeId, paymentIntentId },
      "[DivinityCoin] payment.requires_action for unknown pledge — acknowledged, no-op"
    );
    return { success: true, message: "No pledge matched; acknowledged" };
  }

  // Idempotent no-op on terminal states. A requires_action that arrives
  // after the pledge has already completed (e.g. challenge was resolved
  // in-band before the webhook landed) is informational only.
  if (pledge.status !== "PENDING") {
    paymentsDivinitycoinLogger.info(
      { pledgeId: pledge.id, status: pledge.status },
      "[DivinityCoin] payment.requires_action on non-PENDING pledge — no-op"
    );
    return { success: true, message: `Pledge already ${pledge.status}` };
  }

  // Dedupe: if we've already stamped this on the pledge, skip the
  // (idempotent) metadata write and avoid log spam. Tracks the most
  // recent payment intent so a fresh requires_action on a retry
  // re-stamps with the new intent's recovery info.
  const existingMeta = (typeof pledge.metadata === "object" && pledge.metadata !== null)
    ? pledge.metadata as Record<string, unknown>
    : {};
  const existingRequiresAction = existingMeta.dcRequiresAction as Record<string, unknown> | undefined;
  if (existingRequiresAction && existingRequiresAction.paymentIntentId === paymentIntentId) {
    paymentsDivinitycoinLogger.info(
      { pledgeId: pledge.id, paymentIntentId },
      "[DivinityCoin] payment.requires_action already recorded — skipping"
    );
    return { success: true, message: "Already recorded" };
  }

  // updateMany (not update) so a race with admin-cancel / soft-delete
  // between the findFirst above and this write doesn't throw P2025.
  // Webhooks retry; an unrecoverable 500 here would have the provider
  // pound the endpoint every minute (seen 2x in prod May 23 + May 25
  // before this fix). If the row is gone by the time we get here, the
  // backer is no longer waiting on a recovery flow anyway — log and
  // ack the webhook.
  const requiresActionUpdate = await db.pledge.updateMany({
    where: { id: pledge.id, deletedAt: null },
    data: {
      metadata: {
        ...existingMeta,
        dcRequiresAction: {
          paymentIntentId: paymentIntentId || null,
          clientSecret: clientSecret || null,
          nextActionType,
          type: upchargeOrInitial,
          detectedAt: new Date().toISOString(),
          source: "divinitycoin_webhook",
        },
      },
    },
  });

  if (requiresActionUpdate.count === 0) {
    paymentsDivinitycoinLogger.info(
      { pledgeId: pledge.id, paymentIntentId },
      "[DivinityCoin] payment.requires_action — pledge gone between findFirst and update (soft-deleted or hard-removed); acknowledged"
    );
    return { success: true, message: "Pledge no longer present; acknowledged" };
  }

  paymentsDivinitycoinLogger.info(
    { pledgeId: pledge.id, paymentIntentId },
    "[DivinityCoin] payment.requires_action recorded on pledge metadata"
  );

  // Email recovery (intentionally skipped in Phase 1 — see WhiteLabelFlip.md
  // decision: a recovery link without a recovery destination is noise.
  // Phase 4 wires this into a hosted-checkout setup-session redirect.)

  return { success: true, message: "requires_action recorded" };
}

/**
 * Handle checkout.completed webhook event.
 *
 * Fires for white-label hosted checkout sessions when the user finishes
 * card capture (PAYMENT mode) or save-a-card (SETUP mode) on
 * divinitycoin.com.
 *
 * PAYMENT mode: the underlying PaymentIntent fires payment.succeeded
 * in parallel, and handlePaymentSucceeded does the COMPLETED-state
 * commit there. This handler is a no-op for PAYMENT mode — the
 * existing path handles it, no double-counting.
 *
 * SETUP mode: payment.* never fires (no charge yet, just a card save),
 * so this webhook is the only commit trigger besides the user-return
 * /api/pledges/[id]/confirm-dc-checkout route. Both paths call
 * commitDcPledge; the helper's atomic confirmationEmailSent CAS
 * guarantees exactly one runs the side effects.
 */
export async function handleCheckoutCompleted(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const sessionId = data.sessionId;
  const mode = data.mode;
  paymentsDivinitycoinLogger.info(
    {
      sessionId,
      mode,
      paymentIntentId: data.paymentIntentId,
      setupIntentId: data.setupIntentId,
      paymentMethodId: data.paymentMethodId,
      pledgeId: data.pledgeId,
    },
    "[DivinityCoin] checkout.completed received"
  );

  if (!sessionId) {
    return { success: false, error: "sessionId required" };
  }
  if ((data as Record<string, unknown>).pledgeAlreadyPaid === true) {
    // Two sessions for one pledge both completed: a double charge. Should
    // be impossible with the idempotency key; if it happens, a human must
    // refund one at DC.
    const d = data as Record<string, unknown>;
    paymentsDivinitycoinLogger.error({ sessionId, paidSessionId: d.paidSessionId ?? null, paidPaymentIntentId: d.paidPaymentIntentId ?? null }, "[DivinityCoin] checkout.completed on a pledge already paid on another session — DOUBLE CHARGE");
    await alertAdmins({
      title: "Possible double charge on a DivinityCoin pledge",
      message: `Session ${sessionId} completed for a pledge DivinityCoin says was already paid on session ${String(d.paidSessionId ?? "?")} (intent ${String(d.paidPaymentIntentId ?? "?")}). One of the two charges must be refunded at DivinityCoin.`,
      actionUrl: "/admin/reconcile",
      email: true,
    });
  }

  const pledge = await db.pledge.findFirst({
    where: { divinityCoinCheckoutSessionId: sessionId, deletedAt: null },
    select: { id: true, status: true, chargedImmediately: true },
  });

  if (!pledge) {
    paymentsDivinitycoinLogger.info(
      { sessionId },
      "[DivinityCoin] checkout.completed for unknown session — no pledge with this id"
    );
    return { success: true, message: "No pledge with this session id" };
  }

  if (pledge.status !== "PENDING") {
    paymentsDivinitycoinLogger.info(
      { pledgeId: pledge.id, status: pledge.status },
      "[DivinityCoin] checkout.completed: pledge already terminal — no-op"
    );
    return { success: true, message: `Pledge already ${pledge.status}` };
  }

  // PAYMENT mode: ride the existing payment.succeeded path. That
  // handler already handles status flip + counter bumps + reward/addon
  // claims + email — duplicating any of that here would just be a
  // contest with its CAS for no gain. The session-level event is
  // informational for PAYMENT mode.
  if (mode === "payment") {
    paymentsDivinitycoinLogger.info(
      { pledgeId: pledge.id },
      "[DivinityCoin] checkout.completed (PAYMENT mode): leaving commit to payment.succeeded"
    );
    return { success: true, message: "PAYMENT mode — payment.succeeded will commit" };
  }

  // SETUP mode: this webhook IS the commit signal. Race-safely
  // delegate to the shared helper — confirm-dc-checkout may also be
  // running it from the user-return path; commitDcPledge's CAS makes
  // both calls safe.
  const result = await commitDcPledge({
    pledgeId: pledge.id,
    paymentMethodId: typeof data.paymentMethodId === "string" ? data.paymentMethodId : undefined,
    setupIntentId: typeof data.setupIntentId === "string" ? data.setupIntentId : undefined,
    source: "checkout.completed webhook",
  });

  if (!result.ok) {
    paymentsDivinitycoinLogger.error(
      { pledgeId: pledge.id, err: result.error },
      "[DivinityCoin] checkout.completed: commitDcPledge failed"
    );
    return { success: false, error: result.error };
  }

  metrics.dcHostedCheckoutSessions.inc({ state: "completed" });

  return {
    success: true,
    message: result.alreadyCommitted ? "Already committed by another path" : "Pledge committed",
  };
}

/**
 * Handle checkout.failed webhook event.
 *
 * Hosted checkout session ended in a permanent failure (e.g. card
 * declined and DC gave up). Marks the pledge FAILED so it surfaces
 * in the backer dashboard with the right state and so the abandoned-
 * cart cleanup doesn't double-handle it. Idempotent.
 */
export async function handleCheckoutFailed(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const sessionId = data.sessionId;
  // A dead sibling of a session that was paid: DC says so explicitly now.
  // Nothing about the pledge changed; it was paid elsewhere.
  if ((data as Record<string, unknown>).pledgeAlreadyPaid === true) {
    paymentsDivinitycoinLogger.info(
      { sessionId, paidSessionId: (data as Record<string, unknown>).paidSessionId ?? null },
      "[DivinityCoin] checkout event for an abandoned sibling of a paid pledge — ignored"
    );
    return { success: true, message: "Abandoned sibling session; pledge already paid" };
  }
  const reason = data.error || data.reason || "Hosted checkout failed";

  paymentsDivinitycoinLogger.info(
    { sessionId, reason },
    "[DivinityCoin] checkout.failed received"
  );

  if (!sessionId) {
    return { success: false, error: "sessionId required" };
  }

  const pledge = await db.pledge.findFirst({
    where: { divinityCoinCheckoutSessionId: sessionId, deletedAt: null },
    select: {
      id: true,
      status: true,
      projectId: true,
      amount: true,
      rewardId: true,
      confirmationEmailSent: true,
    },
  });

  if (!pledge) {
    return { success: true, message: "No pledge with this session id" };
  }

  if (pledge.status !== "PENDING") {
    return { success: true, message: `Pledge already ${pledge.status}` };
  }

  // CAS for idempotent webhook retries
  const checkoutFailCas = await db.pledge.updateMany({
    where: { id: pledge.id, status: "PENDING", deletedAt: null },
    data: {
      status: "FAILED",
      lastFailureReason: reason,
    },
  });
  // If this pledge was already counted (rare for hosted checkout, but a
  // commit racing a late failure event can leave it so), take it back out
  // of the campaign totals.
  if (checkoutFailCas.count > 0) {
    await unwindCountedPledge(pledge);
  }

  metrics.dcHostedCheckoutSessions.inc({ state: "failed" });

  paymentsDivinitycoinLogger.info(
    { pledgeId: pledge.id },
    "[DivinityCoin] checkout.failed: pledge marked FAILED"
  );
  return { success: true, message: "Pledge marked as failed" };
}

/**
 * Handle checkout.expired webhook event.
 *
 * Session passed its expiresAt (default 30 min) without completion.
 * Logged for visibility; the existing abandoned-cart cleanup cron
 * handles the actual pledge teardown so we don't fight it. Idempotent.
 */
export async function handleCheckoutExpired(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const sessionId = data.sessionId;
  // A dead sibling of a session that was paid: DC says so explicitly now.
  // Nothing about the pledge changed; it was paid elsewhere.
  if ((data as Record<string, unknown>).pledgeAlreadyPaid === true) {
    paymentsDivinitycoinLogger.info(
      { sessionId, paidSessionId: (data as Record<string, unknown>).paidSessionId ?? null },
      "[DivinityCoin] checkout event for an abandoned sibling of a paid pledge — ignored"
    );
    return { success: true, message: "Abandoned sibling session; pledge already paid" };
  }
  metrics.dcHostedCheckoutSessions.inc({ state: "expired" });
  paymentsDivinitycoinLogger.info(
    { sessionId },
    "[DivinityCoin] checkout.expired received — abandoned-cart cron will sweep"
  );
  return { success: true, message: "Acknowledged; cleanup handled by cron" };
}

/**
 * Handle checkout.canceled webhook event.
 *
 * User clicked cancel on the hosted page. Same handling as expired —
 * log and let the abandoned-cart cron clean up.
 */
export async function handleCheckoutCanceled(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const sessionId = data.sessionId;
  // A dead sibling of a session that was paid: DC says so explicitly now.
  // Nothing about the pledge changed; it was paid elsewhere.
  if ((data as Record<string, unknown>).pledgeAlreadyPaid === true) {
    paymentsDivinitycoinLogger.info(
      { sessionId, paidSessionId: (data as Record<string, unknown>).paidSessionId ?? null },
      "[DivinityCoin] checkout event for an abandoned sibling of a paid pledge — ignored"
    );
    return { success: true, message: "Abandoned sibling session; pledge already paid" };
  }
  metrics.dcHostedCheckoutSessions.inc({ state: "canceled" });
  paymentsDivinitycoinLogger.info(
    { sessionId },
    "[DivinityCoin] checkout.canceled received — abandoned-cart cron will sweep"
  );
  return { success: true, message: "Acknowledged; cleanup handled by cron" };
}

/**
 * Handle refund.completed webhook event
 * DivinityCoin calls this when a refund has been processed on their end
 * (e.g. Stripe refund completed for a card payment).
 */
export async function handleRefundCompleted(
  data: NonNullable<DivinityCoinWebhookRequest["data"]>
): Promise<PaymentEventResponse> {
  const { pledgeId, paymentId, refundId, amount } = data;
  const purchaseId = data.purchaseId as string | undefined;

  // Handle marketplace purchase refund
  if (purchaseId && isMarketplacePurchaseId(purchaseId)) {
    paymentsDivinitycoinLogger.info(`[DivinityCoin] Marketplace refund completed: purchase=${purchaseId}, refund=${refundId}, amount=${amount}`);

    try {
      const purchase = await db.marketplacePurchase.findUnique({
        where: { id: purchaseId },
        select: { id: true, status: true, buyerId: true, bookId: true, amount: true },
      });

      if (!purchase) {
        return { success: false, error: `Purchase ${purchaseId} not found` };
      }

      if (purchase.status === "REFUNDED") {
        return { success: true, message: "Purchase already refunded" };
      }

      // CAS on status COMPLETED → REFUNDED so webhook retries don't
      // double-decrement purchaseCount and create duplicate REFUND
      // transaction records.
      const wasCompleted = purchase.status === "COMPLETED";
      const refundCas = await db.marketplacePurchase.updateMany({
        where: { id: purchaseId, status: { not: "REFUNDED" } },
        data: {
          status: "REFUNDED",
          refundedAt: new Date(),
          refundReason: "Refund completed via DivinityCoin",
        },
      });
      if (refundCas.count === 0) {
        return { success: true, message: "Purchase already refunded by concurrent webhook" };
      }

      await db.$transaction(async (tx) => {
        // Decrement purchase count if was completed (only runs for
        // the webhook delivery that actually flipped the status).
        if (wasCompleted) {
          await tx.marketplaceBook.update({
            where: { id: purchase.bookId },
            data: {
              purchaseCount: { decrement: 1 },
            },
          });
        }

        await tx.divinityCoinTransaction.create({
          data: {
            userId: purchase.buyerId,
            amount: -(amount || Number(purchase.amount)),
            type: "REFUND",
            description: `Marketplace refund via DivinityCoin`,
            metadata: JSON.stringify({
              purchaseId,
              bookId: purchase.bookId,
              paymentId,
              refundId,
              processedAt: new Date().toISOString(),
              source: "divinitycoin_webhook",
            }),
          },
        });
      });

      paymentsDivinitycoinLogger.info(`[DivinityCoin] Purchase ${purchaseId} marked as REFUNDED via webhook`);
      return { success: true, message: "Purchase refund recorded" };
    } catch (error) {
      paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling refund.completed for purchase ${purchaseId}:`);
      throw error;
    }
  }

  if (!pledgeId) {
    return { success: false, error: "pledgeId or purchaseId is required" };
  }

  // Reversal of a creator's card charge (a funded refund the processor
  // refused). Already recorded by the reversal path; nothing to unwind.
  if (isFundedRefundKey(pledgeId) || String(pledgeId).startsWith("recoup:")) {
    return { success: true, message: "Card-charge reversal acknowledged" };
  }

  paymentsDivinitycoinLogger.info(`[DivinityCoin] Refund completed: pledge=${pledgeId}, refund=${refundId}, amount=${amount}`);

  try {
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId , deletedAt: null },
      select: { id: true, status: true, userId: true, projectId: true, amount: true, rewardId: true, confirmationEmailSent: true },
    });

    if (!pledge) {
      return { success: false, error: `Pledge ${pledgeId} not found` };
    }

    // If already refunded, skip
    if (pledge.status === "REFUNDED") {
      return { success: true, message: "Pledge already refunded" };
    }

    // A PARTIAL refund (creator refunded shipping, an add-on, etc.) must not
    // flip the whole pledge REFUNDED and unwind the full amount — that
    // double-unwound money that was only partially returned. Record just the
    // returned portion and keep the pledge COMPLETED.
    // DC sends `amount` in cents, like every other DC webhook (see
    // handlePaymentSucceeded). Reading it as dollars made a $24.00 partial
    // refund (2400) look larger than the $54.00 pledge, so the pledge was
    // flipped REFUNDED and a -$2,400 ledger row written for a refund of a
    // quarter of the order.
    const pledgeTotal = Number(pledge.amount);
    const refundAmount = typeof amount === "number" && amount > 0 ? Math.round(amount) / 100 : pledgeTotal;
    if (refundAmount < pledgeTotal - 0.005) {
      if (refundId) {
        const dup = await db.divinityCoinTransaction.findFirst({
          where: { pledgeId: pledge.id, type: "REFUND", metadata: { contains: refundId } },
          select: { id: true },
        });
        if (dup) {
          return { success: true, message: "Partial refund already recorded" };
        }
      }
      await db.$transaction(async (tx) => {
        await tx.divinityCoinTransaction.create({
          data: {
            userId: pledge.userId,
            pledgeId: pledge.id,
            amount: -refundAmount,
            type: "REFUND",
            description: `Partial refund completed via DivinityCoin`,
            metadata: JSON.stringify({
              paymentId,
              refundId,
              partial: true,
              processedAt: new Date().toISOString(),
              source: "divinitycoin_webhook",
            }),
          },
        });
        await tx.pledge.update({
          where: { id: pledge.id },
          data: { amount: { decrement: refundAmount } },
        });
        if (pledge.confirmationEmailSent) {
          await tx.project.update({
            where: { id: pledge.projectId },
            data: { currentAmount: { decrement: refundAmount } },
          });
        }
      });
      paymentsDivinitycoinLogger.info(`[DivinityCoin] Partial refund of $${refundAmount} recorded for pledge ${pledgeId}`);
      return { success: true, message: "Partial refund recorded" };
    }

    // CAS on status → REFUNDED so webhook retries don't double-
    // decrement project stats and double-decrement reward slots.
    const pledgeRefundCas = await db.pledge.updateMany({
      where: { id: pledgeId, status: { not: "REFUNDED" }, deletedAt: null },
      data: {
        status: "REFUNDED",
        lastFailureReason: "Refund completed via DivinityCoin",
      },
    });
    if (pledgeRefundCas.count === 0) {
      return { success: true, message: "Pledge already refunded by concurrent webhook" };
    }

    // Refunds we issued ourselves (cancel, order edit, creator/admin refund)
    // already wrote their ledger row with this refundId; the webhook still
    // flips the status and unwinds stats but must not add a second row.
    const alreadyLedgered = refundId
      ? await db.divinityCoinTransaction.findFirst({
          where: { pledgeId: pledge.id, type: "REFUND", metadata: { contains: refundId } },
          select: { id: true },
        })
      : null;

    await db.$transaction(async (tx) => {
      // Record the refund transaction
      if (!alreadyLedgered) {
        await tx.divinityCoinTransaction.create({
          data: {
            userId: pledge.userId,
            pledgeId: pledge.id,
            amount: -refundAmount,
            type: "REFUND",
            description: `Refund completed via DivinityCoin`,
            metadata: JSON.stringify({
              paymentId,
              refundId,
              processedAt: new Date().toISOString(),
              source: "divinitycoin_webhook",
            }),
          },
        });
      }

      // Only decrement project stats if stats were previously counted
      if (pledge.confirmationEmailSent) {
        await tx.project.update({
          where: { id: pledge.projectId },
          data: {
            backerCount: { decrement: 1 },
            currentAmount: { decrement: Number(pledge.amount) },
          },
        });
      }
    });

    // Add-on units come back too (no refund/cancel path released them before).
    await releaseAddonSlots(pledge.id);

    // Restore reward slot outside transaction (raw SQL not supported in array transactions)
    if (pledge.rewardId) {
      await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`;
    }

    paymentsDivinitycoinLogger.info(`[DivinityCoin] Pledge ${pledgeId} marked as REFUNDED via webhook`);
    return { success: true, message: "Refund recorded" };
  } catch (error) {
    paymentsDivinitycoinLogger.error({ err: error }, `[DivinityCoin] Error handling refund.completed for pledge ${pledgeId}:`);
    throw error;
  }
}
