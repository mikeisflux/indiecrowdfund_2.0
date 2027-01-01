import { refundDcPledge } from "@/lib/payments/divinitycoin/pledge-refunds";
import { refundWhopPledge, readWhopPayments } from "@/lib/payments/whop/refunds";
import { logger } from "@/lib/logger";
import { db } from "@/lib/db";

const log = logger.child({ module: "refund-pledge" });

/**
 * Refund money on a pledge from wherever it was actually paid.
 *
 * A pledge's money can sit with more than one processor. The checkout is on
 * `Pledge.paymentProcessor`; add-ons, upgrades and balances bought after new
 * payments were routed to Whop are Whop payments even on a Divinity Payments
 * pledge. This takes the refund from the Whop payments first (newest first:
 * the latest charge is the money most likely being removed) and the rest
 * from the pledge's own processor.
 *
 * The processor comes from the PLEDGE. Never pass the project's.
 *
 * PayPal pledges are not handled here; their callers keep their own code.
 */

export interface RefundPledgeInput {
  pledge: {
    id: string;
    userId: string;
    paymentProcessor: string;
    divinityCoinPaymentId: string | null;
    whopPaymentId: string | null;
    metadata: unknown;
  };
  amountCents: number;
  reason: string;
  requestedBy: "user" | "creator" | "admin";
  /** Tag on the refund attempt ("pledge-cancel", "pledge-decrease", ...). */
  purpose: string;
  /** Ledger description for Divinity Payments refunds. */
  description: string;
  ledgerMetadata?: Record<string, unknown>;
  /** Leave balance / shipping payments alone (an order decrease). */
  excludeBalanceCharges?: boolean;
}

export interface RefundPledgePart {
  processor: "WHOP" | "DIVINITYCOIN";
  reference: string | null;
  amountCents: number;
}

export type RefundPledgeResult =
  | { success: true; refundedCents: number; parts: RefundPledgePart[] }
  | {
      success: false;
      error: string;
      /** Money that did go back before the failure; callers must account for it. */
      refundedCents: number;
      parts: RefundPledgePart[];
      /** A processor gave no decision: money may be moving. Do not retry blindly. */
      uncertain?: boolean;
      /** The pledge's processor has no refund path here (PayPal, Stripe, NMI). */
      unsupported?: boolean;
    };

/**
 * One ledger row per Whop payment refunded, mirroring what refundDcPledge
 * writes for its charges. `processor: "WHOP"` keeps these rows out of the
 * Divinity Payments charge history (see collectCharges). The money has
 * already moved, so a failed write is logged and never fails the refund.
 */
async function recordWhopRefunds(
  input: RefundPledgeInput,
  refunds: { paymentId: string; amountCents: number }[],
  requested: number
): Promise<void> {
  for (const [index, r] of refunds.entries()) {
    try {
      await db.divinityCoinTransaction.create({
        data: {
          userId: input.pledge.userId,
          pledgeId: input.pledge.id,
          amount: -(r.amountCents / 100),
          type: "REFUND",
          description: refunds.length > 1 ? `${input.description} (part ${index + 1})` : input.description,
          metadata: JSON.stringify({
            ...(input.ledgerMetadata ?? {}),
            processor: "WHOP",
            whopPaymentId: r.paymentId,
            requestedBy: input.requestedBy,
            reason: input.reason,
            purpose: input.purpose,
            refundAmount: r.amountCents / 100,
            requestedAmount: requested / 100,
            processedAt: new Date().toISOString(),
          }),
        },
      });
    } catch (err) {
      log.error({ pledgeId: input.pledge.id, whopPaymentId: r.paymentId, err: String(err) }, "[refund] could not write the Whop refund ledger row");
    }
  }
}

export function supportsPledgeRefund(processor: string): boolean {
  return processor === "DIVINITYCOIN" || processor === "WHOP";
}

export async function refundPledgeMoney(input: RefundPledgeInput): Promise<RefundPledgeResult> {
  const { pledge } = input;
  const requested = Math.round(input.amountCents);
  if (requested <= 0) {
    return { success: false, error: "Refund amount must be greater than zero", refundedCents: 0, parts: [] };
  }
  if (!supportsPledgeRefund(pledge.paymentProcessor)) {
    return { success: false, error: "No supported refund path for this pledge's payment processor", refundedCents: 0, parts: [], unsupported: true };
  }

  const parts: RefundPledgePart[] = [];
  let remaining = requested;

  // 1. Whop. On a Whop pledge that is all of the money. On any other
  //    pledge it is only the later payments recorded against it.
  const isWhopPledge = pledge.paymentProcessor === "WHOP";
  if (isWhopPledge || readWhopPayments(pledge.metadata).length > 0) {
    const whop = await refundWhopPledge({
      pledge,
      amountCents: remaining,
      excludeBalanceCharges: input.excludeBalanceCharges,
      extrasOnly: !isWhopPledge,
      upTo: !isWhopPledge,
    });
    for (const r of whop.refunds) parts.push({ processor: "WHOP", reference: r.paymentId, amountCents: r.amountCents });
    remaining -= whop.refundedCents;
    await recordWhopRefunds(input, whop.refunds, requested);
    if (!whop.success) {
      log.error({ pledgeId: pledge.id, requested, parts, err: whop.error }, "[refund] Whop refund failed");
      return { success: false, error: whop.error, refundedCents: requested - remaining, parts, uncertain: whop.uncertain };
    }
    if (isWhopPledge) return { success: true, refundedCents: requested - remaining, parts };
  }

  if (remaining <= 0) return { success: true, refundedCents: requested, parts };

  // 2. Divinity Payments holds the rest.
  if (!pledge.divinityCoinPaymentId) {
    return {
      success: false,
      error: "DivinityCoin payment ID not found for this pledge",
      refundedCents: requested - remaining,
      parts,
    };
  }
  const dc = await refundDcPledge({
    pledge,
    amountCents: remaining,
    reason: input.reason,
    requestedBy: input.requestedBy,
    purpose: input.purpose,
    description: input.description,
    ledgerMetadata: input.ledgerMetadata,
    excludeBalanceCharges: input.excludeBalanceCharges,
  });
  for (const r of dc.refunds) parts.push({ processor: "DIVINITYCOIN", reference: r.refundId ?? r.paymentIntentId, amountCents: r.amountCents });
  remaining -= dc.refundedCents;
  if (!dc.success) {
    return { success: false, error: dc.error, refundedCents: requested - remaining, parts, uncertain: dc.uncertain };
  }
  return { success: true, refundedCents: requested - remaining, parts };
}
