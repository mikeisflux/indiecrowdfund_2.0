import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { lookupDcPledgePayment, getDcSetupIntent } from "@/lib/payments/divinitycoin/saved-cards";
import { getWhopClient, getWhopConfig } from "@/lib/payments/whop/config";
import { findWhopSetupIntent } from "@/lib/payments/whop/saved-cards";

const log = logger.child({ module: "abandoned-carts" });

/**
 * Clearing abandoned carts, for every backer at once.
 *
 * An abandoned cart is a pledge a backer started and never finished: it is
 * PENDING, was never counted toward the campaign, and has no card on file.
 * They pile up on whichever processor was in use, and after checkout moves
 * to another processor the old ones can never be completed where they
 * were started.
 *
 * The one thing this must never do is clear a cart that was actually paid.
 * "PENDING with no confirmation" is also what a paid pledge looks like when
 * the browser callback and the webhook were both lost, and a pledge cleared
 * in that state is money taken with nothing to show for it. So:
 *
 *  - A cart that never opened a checkout with a processor cannot have been
 *    paid. It is deleted.
 *  - A cart that did open one is cleared only after that processor says,
 *    in answer to a direct question, that nothing was paid and no card was
 *    saved. It is then marked FAILED, not deleted: if a payment ever does
 *    arrive for it, the Divinity Payments and Whop webhooks both complete
 *    a FAILED pledge, so the decision can be undone by the facts.
 *  - If the processor says it was paid, or cannot be reached, the cart is
 *    left exactly as it is and reported.
 *
 * Nothing here commits, charges or refunds. It only removes.
 */

export const CART_CLEARED_REASON = "Checkout was not completed (abandoned cart cleared)";

/** Young carts are left alone: the backer may be typing a card number. */
export const DEFAULT_MIN_AGE_MINUTES = 60;

/** Carts checked against a processor per run (bounds the API traffic). */
const MAX_VERIFIED_PER_RUN = 40;

export type CartProcessor = "DIVINITYCOIN" | "WHOP";

export interface Cart {
  id: string;
  paymentProcessor: string;
  amount: unknown;
  createdAt: Date;
  chargedImmediately: boolean;
  divinityCoinPaymentId: string | null;
  divinityCoinCheckoutSessionId: string | null;
  divinityCoinSetupIntentId: string | null;
  whopCheckoutId: string | null;
  whopPaymentId: string | null;
}

export type CartEvidence =
  /** Never opened a checkout with a processor: nothing could have been paid. */
  | { kind: "none" }
  /** The processor answered: nothing paid, no card saved. */
  | { kind: "unpaid" }
  /** The processor holds money or a saved card for it. */
  | { kind: "paid"; detail: string }
  /** The processor could not be asked, or its answer was not clear. */
  | { kind: "unknown"; detail: string };

export type CartDecision = "delete" | "retire" | "keep";

/** The whole policy, in one place. */
export function decideCart(evidence: CartEvidence): CartDecision {
  if (evidence.kind === "none") return "delete";
  if (evidence.kind === "unpaid") return "retire";
  return "keep";
}

export function openedACheckout(cart: Cart): boolean {
  return !!(
    cart.divinityCoinPaymentId ||
    cart.divinityCoinCheckoutSessionId ||
    cart.divinityCoinSetupIntentId ||
    cart.whopCheckoutId ||
    cart.whopPaymentId
  );
}

/** The rows that count as abandoned carts. Re-applied on every write. */
function cartWhere(cutoff: Date, processors: CartProcessor[]) {
  return {
    status: "PENDING" as const,
    deletedAt: null,
    // Counted toward the campaign = a real pledge, never a cart.
    confirmationEmailSent: false,
    createdAt: { lt: cutoff },
    paymentProcessor: { in: processors },
    // A card on file is a pledge waiting for its campaign to fund.
    stripePaymentMethodId: null,
    divinityCoinPaymentMethodId: null,
    whopPaymentMethodId: null,
    // An authorized PayPal pledge is money owed. Not ours to clear.
    paypalAuthorizationId: null,
  };
}

const CART_SELECT = {
  id: true,
  paymentProcessor: true,
  amount: true,
  createdAt: true,
  chargedImmediately: true,
  divinityCoinPaymentId: true,
  divinityCoinCheckoutSessionId: true,
  divinityCoinSetupIntentId: true,
  whopCheckoutId: true,
  whopPaymentId: true,
} as const;

/** How many abandoned carts there are right now, by processor. No processor is asked. */
export async function countAbandonedCarts(
  minAgeMinutes = DEFAULT_MIN_AGE_MINUTES
): Promise<{ total: number; amount: number; byProcessor: Record<string, number>; oldest: string | null }> {
  const cutoff = new Date(Date.now() - Math.max(15, minAgeMinutes) * 60 * 1000);
  const where = cartWhere(cutoff, ["DIVINITYCOIN", "WHOP"]);
  const [groups, oldest] = await Promise.all([
    db.pledge.groupBy({ by: ["paymentProcessor"], where, _count: { _all: true }, _sum: { amount: true } }),
    db.pledge.findFirst({ where, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
  ]);
  const byProcessor: Record<string, number> = {};
  let total = 0;
  let amount = 0;
  for (const g of groups as { paymentProcessor: string | null; _count: { _all: number }; _sum: { amount: unknown } }[]) {
    byProcessor[g.paymentProcessor ?? "UNKNOWN"] = g._count._all;
    total += g._count._all;
    amount += Number(g._sum.amount ?? 0);
  }
  return { total, amount, byProcessor, oldest: oldest ? oldest.createdAt.toISOString() : null };
}

async function dcEvidence(cart: Cart, hasLocalPayment: boolean): Promise<CartEvidence> {
  if (hasLocalPayment) return { kind: "paid", detail: "a Divinity Payments payment is recorded for it" };
  if (!cart.divinityCoinPaymentId && !cart.divinityCoinCheckoutSessionId && !cart.divinityCoinSetupIntentId) {
    return { kind: "none" };
  }
  const record = await lookupDcPledgePayment(cart.id);
  if (!record.success) return { kind: "unknown", detail: `Divinity Payments did not answer (${record.error})` };
  if (record.paid) return { kind: "paid", detail: "Divinity Payments shows a successful payment" };
  if (cart.divinityCoinSetupIntentId) {
    const setup = await getDcSetupIntent(cart.divinityCoinSetupIntentId);
    if (!setup.success) return { kind: "unknown", detail: `Divinity Payments did not answer (${setup.error})` };
    if (setup.status === "succeeded") return { kind: "paid", detail: "Divinity Payments shows a saved card" };
    if (setup.status === "processing") return { kind: "unknown", detail: "Divinity Payments is still saving the card" };
  }
  return { kind: "unpaid" };
}

interface WhopPaymentRow {
  id?: string;
  status?: string | null;
  substatus?: string | null;
  checkout_configuration_id?: string | null;
  checkout_configuration?: { id?: string | null } | null;
  metadata?: Record<string, unknown> | null;
}

/** Whop payments that were paid or are still in flight, by checkout and by pledge. */
interface WhopPaymentIndex {
  checkouts: Set<string>;
  pledges: Set<string>;
}

/**
 * One pass over the company's Whop payments since `since`. Returns null when
 * Whop cannot be read, or the window holds more payments than we are
 * willing to page through: then no Whop cart can be cleared this run.
 */
async function loadWhopPayments(since: Date): Promise<WhopPaymentIndex | null> {
  try {
    const config = await getWhopConfig();
    const client = await getWhopClient();
    const index: WhopPaymentIndex = { checkouts: new Set(), pledges: new Set() };
    let seen = 0;
    for await (const row of client.payments.list({
      company_id: config.companyId,
      created_after: since.toISOString(),
      first: 100,
    })) {
      if (++seen > 5000) return null;
      const payment = row as unknown as WhopPaymentRow;
      const paid = payment.status === "paid" || payment.substatus === "succeeded";
      const inFlight = payment.status === "pending" || payment.status === "unresolved";
      if (!paid && !inFlight) continue;
      const checkoutId = payment.checkout_configuration_id || payment.checkout_configuration?.id;
      if (checkoutId) index.checkouts.add(checkoutId);
      const pledgeId = payment.metadata?.pledgeId;
      // An upcharge belongs to a pledge that is already complete, not to a cart.
      if (typeof pledgeId === "string" && payment.metadata?.type !== "upcharge") index.pledges.add(pledgeId);
    }
    return index;
  } catch (err) {
    log.error({ err: String(err) }, "Could not read Whop payments; no Whop cart will be cleared this run");
    return null;
  }
}

async function whopEvidence(cart: Cart, index: WhopPaymentIndex | null): Promise<CartEvidence> {
  if (cart.whopPaymentId) return { kind: "paid", detail: "a Whop payment is recorded for it" };
  if (!cart.whopCheckoutId) return { kind: "none" };
  if (!index) return { kind: "unknown", detail: "Whop could not be reached" };
  if (index.checkouts.has(cart.whopCheckoutId) || index.pledges.has(cart.id)) {
    return { kind: "paid", detail: "Whop shows a payment for this checkout" };
  }
  if (!cart.chargedImmediately) {
    // A save-card checkout charges nothing, so there is no payment to find.
    // Ask whether a card was saved instead.
    try {
      const setup = await findWhopSetupIntent(cart.whopCheckoutId, new Date(cart.createdAt.getTime() - 60 * 60 * 1000));
      if (setup.status === "succeeded") return { kind: "paid", detail: "Whop shows a saved card" };
      if (setup.status === "processing" || setup.status === "requires_action") {
        return { kind: "unknown", detail: "Whop is still saving the card" };
      }
    } catch (err) {
      return { kind: "unknown", detail: `Whop did not answer (${String(err)})` };
    }
  }
  return { kind: "unpaid" };
}

export interface ProcessorTally {
  found: number;
  deleted: number;
  retired: number;
  keptPaid: number;
  keptUnverified: number;
}

export interface ClearCartsResult {
  dryRun: boolean;
  /** Carts old enough to be considered. */
  found: number;
  /** Removed outright: they never opened a checkout. */
  deleted: number;
  /** Marked not completed after the processor confirmed nothing was paid. */
  retired: number;
  /** Left alone because the processor holds money or a card for them. */
  keptPaid: number;
  /** Left alone because the processor could not confirm either way. */
  keptUnverified: number;
  /** Not looked at this run (the per-run limit). Run again to continue. */
  remaining: number;
  byProcessor: Record<string, ProcessorTally>;
  /** Pledge ids that look paid but are not recorded as pledges. */
  needsAttention: { pledgeId: string; processor: string; amount: number; reason: string }[];
}

function emptyTally(): ProcessorTally {
  return { found: 0, deleted: 0, retired: 0, keptPaid: 0, keptUnverified: 0 };
}

/**
 * Clear abandoned carts across the whole platform.
 *
 * `dryRun` asks the processors the same questions and reports what would
 * happen, changing nothing. Runs are bounded; call again while `remaining`
 * is above zero. `skipIds` are carts an earlier call in the same sweep
 * already looked at and kept, so repeated calls move on to new ones.
 */
export async function clearAbandonedCarts(opts: {
  dryRun?: boolean;
  minAgeMinutes?: number;
  processors?: CartProcessor[];
  skipIds?: string[];
  source: string;
}): Promise<ClearCartsResult & { examinedIds: string[] }> {
  const dryRun = !!opts.dryRun;
  const processors = opts.processors?.length ? opts.processors : (["DIVINITYCOIN", "WHOP"] as CartProcessor[]);
  const minAge = Math.max(15, opts.minAgeMinutes ?? DEFAULT_MIN_AGE_MINUTES);
  const cutoff = new Date(Date.now() - minAge * 60 * 1000);
  const baseWhere = cartWhere(cutoff, processors);
  const skip = (opts.skipIds ?? []).slice(0, 2000);
  const where = skip.length ? { ...baseWhere, id: { notIn: skip } } : baseWhere;

  const carts = (await db.pledge.findMany({
    where,
    select: CART_SELECT,
    orderBy: { createdAt: "asc" },
    take: 1000,
  })) as Cart[];

  const result: ClearCartsResult & { examinedIds: string[] } = {
    dryRun,
    found: carts.length,
    deleted: 0,
    retired: 0,
    keptPaid: 0,
    keptUnverified: 0,
    remaining: 0,
    byProcessor: {},
    needsAttention: [],
    examinedIds: [],
  };
  if (carts.length === 0) return result;

  // Payments our own ledger already holds for any of these carts.
  const localPayments = await db.divinityCoinTransaction.findMany({
    where: { pledgeId: { in: carts.map((c) => c.id) }, type: "PAYMENT" },
    select: { pledgeId: true },
  });
  const locallyPaid = new Set(
    localPayments.map((t: { pledgeId: string | null }) => t.pledgeId).filter((id: string | null): id is string => !!id)
  );

  const whopCarts = carts.filter((c) => c.paymentProcessor === "WHOP" && c.whopCheckoutId && !c.whopPaymentId);
  const whopIndex =
    whopCarts.length > 0
      ? await loadWhopPayments(new Date(Math.min(...whopCarts.map((c) => c.createdAt.getTime())) - 60 * 60 * 1000))
      : null;

  let verified = 0;
  for (const cart of carts) {
    const needsProcessor = openedACheckout(cart);
    if (needsProcessor && verified >= MAX_VERIFIED_PER_RUN) {
      result.remaining++;
      continue;
    }
    if (needsProcessor) verified++;
    result.examinedIds.push(cart.id);

    const tally = (result.byProcessor[cart.paymentProcessor] ??= emptyTally());
    tally.found++;

    let evidence: CartEvidence;
    try {
      evidence =
        cart.paymentProcessor === "WHOP"
          ? await whopEvidence(cart, whopIndex)
          : await dcEvidence(cart, locallyPaid.has(cart.id));
    } catch (err) {
      evidence = { kind: "unknown", detail: String(err) };
    }

    const decision = decideCart(evidence);

    if (decision === "keep") {
      if (evidence.kind === "paid") {
        result.keptPaid++;
        tally.keptPaid++;
        result.needsAttention.push({
          pledgeId: cart.id,
          processor: cart.paymentProcessor,
          amount: Number(cart.amount),
          reason: evidence.detail,
        });
      } else {
        result.keptUnverified++;
        tally.keptUnverified++;
      }
      continue;
    }

    if (dryRun) {
      if (decision === "delete") {
        result.deleted++;
        tally.deleted++;
      } else {
        result.retired++;
        tally.retired++;
      }
      continue;
    }

    // The full cart filter is applied again on the write. A backer who
    // finished checkout while we were asking the processor no longer
    // matches it, and is left alone.
    if (decision === "delete") {
      // Still a cart, and still one that never opened a checkout.
      const untouched = {
        ...baseWhere,
        id: cart.id,
        divinityCoinPaymentId: null,
        divinityCoinCheckoutSessionId: null,
        divinityCoinSetupIntentId: null,
        whopCheckoutId: null,
        whopPaymentId: null,
      };
      await db.pledgeAddon.deleteMany({ where: { pledgeId: cart.id, pledge: untouched } });
      await db.emailLog.deleteMany({ where: { pledgeId: cart.id, pledge: untouched } }).catch(() => {});
      const removed = await db.pledge.deleteMany({ where: untouched });
      if (removed.count > 0) {
        result.deleted++;
        tally.deleted++;
      }
    } else {
      const retired = await db.pledge.updateMany({
        where: { ...baseWhere, id: cart.id },
        data: { status: "FAILED", lastFailureReason: CART_CLEARED_REASON },
      });
      if (retired.count > 0) {
        result.retired++;
        tally.retired++;
      }
    }
  }

  log.info(
    {
      source: opts.source,
      dryRun,
      found: result.found,
      deleted: result.deleted,
      retired: result.retired,
      keptPaid: result.keptPaid,
      keptUnverified: result.keptUnverified,
      remaining: result.remaining,
    },
    dryRun ? "Abandoned cart sweep (dry run)" : "Abandoned cart sweep"
  );
  return result;
}
