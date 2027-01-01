import { getWhopClient } from "./config";
import { logger } from "@/lib/logger";

const log = logger.child({ module: "whop-refunds" });

/**
 * Refunds on Whop, across every Whop charge that paid for a pledge.
 *
 * A pledge can be paid by more than one Whop payment: the checkout itself
 * (`Pledge.whopPaymentId`) plus one payment per add-on purchase, upgrade,
 * balance or survey charge. Those later payments are recorded on
 * `Pledge.metadata.whopPayments` when they are confirmed. A Divinity
 * Payments pledge can carry them too: once new payments are routed to Whop,
 * its add-ons and balances are Whop payments while the original checkout is
 * not.
 *
 * Whop is the source of truth for what is left to refund on each payment
 * (total minus refunded_amount), so nothing here keeps its own tally.
 */

export interface WhopRecordedPayment {
  id: string;
  amountCents: number;
  /** "upcharge" (add-ons, upgrade), "balance" (balance due, shipping), "survey". */
  kind: string;
  at: string;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Extra Whop payments recorded on a pledge, oldest first. */
export function readWhopPayments(metadata: unknown): WhopRecordedPayment[] {
  const raw = asRecord(metadata).whopPayments;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => asRecord(r))
    .filter((r) => typeof r.id === "string" && r.id.length > 0)
    .map((r) => ({
      id: r.id as string,
      amountCents: Number.isFinite(Number(r.amountCents)) ? Math.round(Number(r.amountCents)) : 0,
      kind: typeof r.kind === "string" ? r.kind : "upcharge",
      at: typeof r.at === "string" ? r.at : "",
    }));
}

/**
 * Metadata with one more recorded Whop payment. Idempotent on the payment
 * id, so a browser confirm and a webhook for the same payment record once.
 * Returns the same object when there is nothing to add.
 */
export function withWhopPayment(
  metadata: unknown,
  payment: { id: string | null | undefined; amountCents: number; kind: string }
): Record<string, unknown> {
  const meta = asRecord(metadata);
  if (!payment.id) return meta;
  const existing = readWhopPayments(meta);
  if (existing.some((p) => p.id === payment.id)) return meta;
  return {
    ...meta,
    whopPayments: [
      ...existing,
      { id: payment.id, amountCents: Math.round(payment.amountCents), kind: payment.kind, at: new Date().toISOString() },
    ],
  };
}

export interface WhopRefundAllocation {
  paymentId: string;
  amountCents: number;
}

export type RefundWhopResult =
  | { success: true; refundedCents: number; refunds: WhopRefundAllocation[] }
  | {
      success: false;
      error: string;
      /** Money that DID go back before the failure. Callers must account for it. */
      refundedCents: number;
      refunds: WhopRefundAllocation[];
      /** Whop gave no answer on the last payment: it may be refunding. */
      uncertain?: boolean;
    };

export interface RefundWhopInput {
  pledge: { id: string; whopPaymentId: string | null; metadata: unknown };
  /** Cents to refund. Omit to refund everything still refundable. */
  amountCents?: number;
  /**
   * Leave balance / shipping payments alone. An order decrease comes out of
   * the order money, not the shipping the backer paid later.
   */
  excludeBalanceCharges?: boolean;
  /** Skip the original checkout payment (used when another processor holds it). */
  extrasOnly?: boolean;
  /**
   * Refund as much of amountCents as Whop holds and report how much that
   * was, instead of failing when Whop cannot cover all of it. Used when the
   * rest of the money sits with another processor.
   */
  upTo?: boolean;
}

interface WhopPaymentState {
  total: number | null;
  refunded_amount: number | null;
  refundable: boolean;
}

function looksUncertain(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  if (typeof status === "number") return status >= 500 || status === 408 || status === 409;
  // No HTTP status: a network failure. The refund may have been accepted.
  return true;
}

/** The Whop payments that paid for this pledge, in the order refunds take from them. */
export function whopRefundOrder(input: RefundWhopInput): string[] {
  const extras = readWhopPayments(input.pledge.metadata)
    .filter((p) => !(input.excludeBalanceCharges && p.kind === "balance"))
    .reverse() // newest first: the latest charge is most likely what is being removed
    .map((p) => p.id);
  const base = input.extrasOnly ? null : input.pledge.whopPaymentId;
  const ordered = [...extras.filter((id) => id !== base)];
  if (base) ordered.push(base);
  return [...new Set(ordered)];
}

export async function refundWhopPledge(input: RefundWhopInput): Promise<RefundWhopResult> {
  const paymentIds = whopRefundOrder(input);
  const wantsAll = input.amountCents === undefined;
  const requested = wantsAll ? Number.POSITIVE_INFINITY : Math.round(input.amountCents as number);

  if (!wantsAll && requested <= 0) {
    return { success: false, error: "Refund amount must be greater than zero", refundedCents: 0, refunds: [] };
  }
  if (paymentIds.length === 0) {
    if (input.upTo) return { success: true, refundedCents: 0, refunds: [] };
    return { success: false, error: "No Whop payment is recorded for this pledge", refundedCents: 0, refunds: [] };
  }

  const client = await getWhopClient();
  const refunds: WhopRefundAllocation[] = [];
  let remaining = requested;
  let refundedCents = 0;
  let lastError: string | null = null;

  for (const paymentId of paymentIds) {
    if (remaining <= 0) break;

    let state: WhopPaymentState;
    try {
      state = (await client.payments.retrieve(paymentId)) as unknown as WhopPaymentState;
    } catch (err) {
      lastError = `Could not read Whop payment ${paymentId}`;
      log.warn({ pledgeId: input.pledge.id, paymentId, err: String(err) }, "[Whop refund] payment lookup failed; trying the next payment");
      continue;
    }

    const totalCents = Math.round(Number(state.total ?? 0) * 100);
    const alreadyCents = Math.round(Number(state.refunded_amount ?? 0) * 100);
    const leftCents = Math.max(0, totalCents - alreadyCents);
    if (leftCents <= 0 || state.refundable === false) continue;

    const take = Math.min(remaining, leftCents);
    const wholePayment = take === totalCents && alreadyCents === 0;

    try {
      await client.payments.refund(paymentId, wholePayment ? undefined : { partial_amount: take / 100 });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (looksUncertain(err)) {
        log.error({ pledgeId: input.pledge.id, paymentId, take, err: lastError }, "[Whop refund] stopped: outcome unknown");
        return { success: false, error: "Whop did not confirm the refund. Check the payment in Whop before trying again.", refundedCents, refunds, uncertain: true };
      }
      log.warn({ pledgeId: input.pledge.id, paymentId, take, err: lastError }, "[Whop refund] payment rejected the refund; trying the next payment");
      continue;
    }

    refunds.push({ paymentId, amountCents: take });
    refundedCents += take;
    remaining -= take;
  }

  if (wantsAll) {
    if (refundedCents > 0) {
      log.info({ pledgeId: input.pledge.id, refunds }, "[Whop refund] refunded everything refundable");
      return { success: true, refundedCents, refunds };
    }
    return { success: false, error: lastError ?? "Whop has nothing left to refund on this pledge", refundedCents: 0, refunds };
  }

  if (input.upTo) return { success: true, refundedCents, refunds };

  if (remaining > 0) {
    const error =
      refundedCents > 0
        ? `Only $${(refundedCents / 100).toFixed(2)} of the $${(requested / 100).toFixed(2)} refund could be processed: ${lastError ?? "the remaining Whop payments have nothing left to refund"}`
        : lastError ?? "Whop has nothing left to refund on this pledge";
    log.error({ pledgeId: input.pledge.id, requested, refundedCents, refunds, err: lastError }, "[Whop refund] could not refund the full amount");
    return { success: false, error, refundedCents, refunds };
  }

  log.info({ pledgeId: input.pledge.id, requested, refunds }, "[Whop refund] refunded across payments");
  return { success: true, refundedCents, refunds };
}
