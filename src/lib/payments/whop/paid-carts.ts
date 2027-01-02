import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { getWhopConfig, getWhopClient } from "./config";
import { resolveWhopSavedCard } from "./saved-cards";
import { commitWhopPledge } from "./commit-pledge";
import { claimRewardSlot, claimAddonSlots, assignBackerNumber } from "@/lib/payments/rewards";
import { notifyPledgeReceived, notifyProjectFunded } from "@/lib/notifications";
import { sendPledgeConfirmationEmail, isEmailTypeEnabled } from "@/lib/email";
import { alertAdmins } from "@/lib/admin-alerts";

const log = logger.child({ module: "whop-paid-carts" });

/**
 * Recording a Whop payment without the backer's browser.
 *
 * A Whop checkout is paid inside Whop's form. The site used to learn of it
 * only when the backer's browser called back, or from Whop's webhook. When
 * neither arrived the payment sat at Whop, the pledge stayed an unfinished
 * cart, the backer saw no confirmation and paid again.
 *
 * So the server asks Whop itself:
 *
 *  - before it opens another checkout for the same backer and campaign
 *    (`createWhopPayment`): a cart that is already paid is recorded and the
 *    backer is shown their pledge instead of a second card form;
 *  - every five minutes, for every unfinished Whop cart
 *    (`/api/cron/process-funded-campaigns`).
 *
 * A paid cart whose backer already has a pledge on the campaign is a second
 * charge, not a second pledge. It is never counted. It is reported to
 * admins to refund, and closed once Whop shows the refund.
 */

export const WHOP_REFUNDED_REASON = "Payment was refunded";

export interface WhopPaymentRow {
  id?: string;
  status?: string | null;
  substatus?: string | null;
  total?: number | null;
  usd_total?: number | null;
  refunded_amount?: number | null;
  refunded_at?: string | null;
  checkout_configuration_id?: string | null;
  checkout_configuration?: { id?: string | null } | null;
  metadata?: Record<string, unknown> | null;
}

export type WhopPaymentState = "paid" | "in_flight" | "refunded" | "none";

/** What a Whop payment means for the cart it belongs to. */
export function classifyWhopPayment(p: WhopPaymentRow): WhopPaymentState {
  const sub = p.substatus ?? "";
  if (sub === "refunded" || sub === "auto_refunded") return "refunded";
  const total = Number(p.total ?? p.usd_total ?? 0);
  if (p.refunded_at && total > 0 && Number(p.refunded_amount ?? 0) >= total - 0.005) return "refunded";
  // A partly refunded or disputed payment was still paid.
  if (p.status === "paid" || sub === "succeeded") return "paid";
  if (p.status === "pending" || p.status === "unresolved") return "in_flight";
  return "none";
}

export interface WhopCartPayment {
  paymentId: string | null;
  state: Exclude<WhopPaymentState, "none">;
}

export interface WhopCartPayments {
  byCheckout: Map<string, WhopCartPayment>;
  byPledge: Map<string, WhopCartPayment>;
}

const RANK: Record<WhopCartPayment["state"], number> = { paid: 3, in_flight: 2, refunded: 1 };

function keep(map: Map<string, WhopCartPayment>, key: string, hit: WhopCartPayment) {
  const existing = map.get(key);
  if (!existing || RANK[hit.state] > RANK[existing.state]) map.set(key, hit);
}

/**
 * One pass over the company's Whop payments since `since`. Null when Whop
 * cannot be read, or the window holds more payments than we will page
 * through: the caller must then treat every cart as unknown.
 */
export async function loadWhopCartPayments(since: Date, maxRows = 5000): Promise<WhopCartPayments | null> {
  try {
    const config = await getWhopConfig();
    const client = await getWhopClient();
    const index: WhopCartPayments = { byCheckout: new Map(), byPledge: new Map() };
    let seen = 0;
    for await (const row of client.payments.list({
      company_id: config.companyId,
      created_after: since.toISOString(),
      first: 100,
    })) {
      if (++seen > maxRows) return null;
      const payment = row as unknown as WhopPaymentRow;
      const state = classifyWhopPayment(payment);
      if (state === "none") continue;
      const hit: WhopCartPayment = { paymentId: payment.id ?? null, state };
      const checkoutId = payment.checkout_configuration_id || payment.checkout_configuration?.id;
      if (checkoutId) keep(index.byCheckout, checkoutId, hit);
      const pledgeId = payment.metadata?.pledgeId;
      // An add-on payment belongs to a pledge that is already complete.
      if (typeof pledgeId === "string" && payment.metadata?.type !== "upcharge") keep(index.byPledge, pledgeId, hit);
    }
    return index;
  } catch (err) {
    log.error({ err: String(err) }, "Could not read Whop payments");
    return null;
  }
}

/** The payment Whop holds for a cart, by its checkout or by its pledge id. */
export function findCartPayment(
  index: WhopCartPayments,
  cart: { id: string; whopCheckoutId: string | null }
): WhopCartPayment | null {
  const a = cart.whopCheckoutId ? index.byCheckout.get(cart.whopCheckoutId) : undefined;
  const b = index.byPledge.get(cart.id);
  if (a && b) return RANK[a.state] >= RANK[b.state] ? a : b;
  return a ?? b ?? null;
}

/** Ask Whop about one cart. `unknown` when Whop could not be read. */
export async function lookupWhopCartPayment(cart: {
  id: string;
  whopCheckoutId: string | null;
  createdAt: Date;
}): Promise<WhopCartPayment | { state: "none" } | { state: "unknown" }> {
  const index = await loadWhopCartPayments(new Date(cart.createdAt.getTime() - 60 * 60 * 1000));
  if (!index) return { state: "unknown" };
  return findCartPayment(index, cart) ?? { state: "none" };
}

export type CompletePaidResult =
  | { ok: true; completed: boolean; duplicateOf?: string }
  | { ok: false; error: string };

/**
 * Record a Whop checkout that Whop says was paid. The caller has already
 * read that from Whop; nothing here trusts a browser.
 *
 * Safe to call from the browser confirm, the webhook's neighbour paths and
 * the sweep at once: the first caller wins and the rest do nothing.
 */
export async function completePaidWhopPledge(input: {
  pledgeId: string;
  paymentId: string | null;
  source: string;
}): Promise<CompletePaidResult> {
  const pledge = await db.pledge.findFirst({
    where: { id: input.pledgeId, deletedAt: null },
    include: {
      project: {
        select: {
          id: true,
          title: true,
          slug: true,
          imageUrl: true,
          currency: true,
          goalAmount: true,
          creatorId: true,
          creator: { select: { vanityUrl: true } },
        },
      },
      user: { select: { id: true, email: true, name: true } },
      reward: { select: { id: true, title: true } },
      addons: { select: { addonId: true, quantity: true } },
    },
  });
  if (!pledge) return { ok: false, error: "Pledge not found" };
  if (pledge.paymentProcessor !== "WHOP") return { ok: false, error: "Not a Whop pledge" };
  if (pledge.confirmationEmailSent) return { ok: true, completed: false };
  if (!pledge.chargedImmediately) return { ok: false, error: "This pledge saves a card; it is not a paid checkout" };

  // One pledge per backer per campaign. If they already have one, this
  // payment is a second charge for the same thing.
  const other = await db.pledge.findFirst({
    where: {
      userId: pledge.userId,
      projectId: pledge.projectId,
      deletedAt: null,
      id: { not: pledge.id },
      OR: [{ status: "COMPLETED" }, { status: "PENDING", confirmationEmailSent: true }],
    },
    select: { id: true },
  });
  if (other) {
    const metadata = (pledge.metadata && typeof pledge.metadata === "object" && !Array.isArray(pledge.metadata)
      ? pledge.metadata
      : {}) as Record<string, unknown>;
    if (!metadata.duplicatePayment) {
      await db.pledge.updateMany({
        where: { id: pledge.id, confirmationEmailSent: false },
        data: {
          metadata: {
            ...metadata,
            duplicatePayment: {
              paymentId: input.paymentId,
              duplicateOf: other.id,
              detectedAt: new Date().toISOString(),
              source: input.source,
            },
          },
        },
      });
      log.warn(
        { pledgeId: pledge.id, paymentId: input.paymentId, duplicateOf: other.id, source: input.source },
        "Whop payment is a second charge for a backer who already has a pledge; not counted"
      );
    }
    return { ok: true, completed: false, duplicateOf: other.id };
  }

  const claimed = await db.pledge.updateMany({
    where: { id: pledge.id, confirmationEmailSent: false, status: { in: ["PENDING", "FAILED"] } },
    data: {
      status: "COMPLETED",
      confirmationEmailSent: true,
      lastFailureReason: null,
      ...(input.paymentId && !pledge.whopPaymentId ? { whopPaymentId: input.paymentId } : {}),
    },
  });
  if (claimed.count === 0) return { ok: true, completed: false };

  const updatedProject = await db.project.update({
    where: { id: pledge.projectId },
    data: { currentAmount: { increment: Number(pledge.amount) }, backerCount: { increment: 1 } },
  });

  if (pledge.rewardId) {
    await claimRewardSlot(pledge.rewardId).catch((err) => log.error({ err: String(err) }, "claimRewardSlot failed"));
  }
  if (pledge.addons.length) {
    await claimAddonSlots(pledge.addons.map((a: { addonId: string; quantity: number }) => ({ id: a.addonId, quantity: a.quantity }))).catch((err) =>
      log.error({ err: String(err) }, "claimAddonSlots failed")
    );
  }
  const backerNumber = await assignBackerNumber(pledge.projectId, pledge.id).catch((err) => {
    log.error({ err: String(err) }, "assignBackerNumber failed");
    return null;
  });

  await notifyPledgeReceived(
    pledge.projectId,
    pledge.project.creatorId,
    pledge.user.name || "A backer",
    Number(pledge.amount)
  ).catch((err) => log.error({ err: String(err) }, "notifyPledgeReceived failed"));

  const goal = Number(pledge.project.goalAmount);
  const raised = Number(updatedProject.currentAmount);
  if (raised >= goal && raised - Number(pledge.amount) < goal) {
    await notifyProjectFunded(pledge.projectId).catch((err) => log.error({ err: String(err) }, "notifyProjectFunded failed"));
  }

  try {
    if ((await isEmailTypeEnabled("pledgeConfirmation")) && pledge.user.email) {
      const shipping = pledge.shippingAddress ? (pledge.shippingAddress as Record<string, string>) : null;
      await sendPledgeConfirmationEmail(
        pledge.user.email,
        pledge.user.name || "Backer",
        pledge.project.title,
        pledge.project.slug,
        Number(pledge.amount),
        pledge.reward?.title || null,
        true,
        pledge.project.imageUrl,
        pledge.project.currency || "USD",
        [],
        shipping
          ? {
              name: shipping.name || null,
              address: shipping.line1 || shipping.address || null,
              city: shipping.city || null,
              state: shipping.state || null,
              postalCode: shipping.postalCode || shipping.zip || null,
              country: shipping.country || null,
            }
          : null,
        pledge.project.creator.vanityUrl ? `/${pledge.project.creator.vanityUrl}/${pledge.project.slug}` : undefined,
        undefined,
        undefined,
        "PAYPAL", // closest analog for Whop (card payment)
        backerNumber ?? undefined
      );
      await db.emailLog.create({
        data: {
          type: "PLEDGE_CONFIRMATION",
          recipientEmail: pledge.user.email,
          subject: `Your pledge to "${pledge.project.title}" is confirmed!`,
          userId: pledge.userId,
          projectId: pledge.project.id,
          pledgeId: pledge.id,
        },
      });
    }
  } catch (err) {
    log.error({ err: String(err), pledgeId: pledge.id }, "Failed to send Whop confirmation email");
  }

  log.info({ pledgeId: pledge.id, paymentId: input.paymentId, source: input.source }, "Whop pledge recorded as paid");
  return { ok: true, completed: true };
}

export interface WhopDuplicatePayment {
  pledgeId: string;
  paymentId: string | null;
  amount: number;
  duplicateOf: string;
  backerEmail: string | null;
  projectTitle: string | null;
}

export interface SettleWhopCartsResult {
  examined: number;
  /** Paid carts recorded as pledges by this run. */
  completed: string[];
  /** Save-card carts whose card Whop holds, committed by this run. */
  cardsCommitted: string[];
  /** Paid carts whose backer already has a pledge: second charges to refund. */
  duplicates: WhopDuplicatePayment[];
  /** Carts closed because Whop shows the payment was refunded. */
  refunded: string[];
  /** Carts Whop is still processing a payment for. */
  inFlight: string[];
  /** Carts Whop holds nothing for. */
  unpaid: string[];
  whopUnreachable: boolean;
}

// How far back a run looks. One pass reads every company payment since the
// oldest cart it is asked about, so the five-minute sweep keeps this short;
// the admin button looks further.
const DEFAULT_LOOKBACK_DAYS = 2;
export const WHOP_CART_FULL_LOOKBACK_DAYS = 30;
const SAVED_CARD_LOOKBACK_DAYS = 7;
const MAX_SAVED_CARD_LOOKUPS = 10;

/**
 * Ask Whop about unfinished Whop carts and record the ones that were paid.
 * Scope it to one backer and campaign, or leave it open to sweep them all.
 */
export async function settleWhopCarts(opts: {
  source: string;
  userId?: string;
  projectId?: string;
  limit?: number;
  lookbackDays?: number;
}): Promise<SettleWhopCartsResult> {
  const result: SettleWhopCartsResult = {
    examined: 0,
    completed: [],
    cardsCommitted: [],
    duplicates: [],
    refunded: [],
    inFlight: [],
    unpaid: [],
    whopUnreachable: false,
  };

  const carts = await db.pledge.findMany({
    where: {
      paymentProcessor: "WHOP",
      deletedAt: null,
      confirmationEmailSent: false,
      whopPaymentMethodId: null,
      whopCheckoutId: { not: null },
      createdAt: { gte: new Date(Date.now() - (opts.lookbackDays ?? DEFAULT_LOOKBACK_DAYS) * 24 * 60 * 60 * 1000) },
      // A cart the cleanup closed can still have been paid afterwards.
      OR: [{ status: "PENDING" }, { status: "FAILED", chargedImmediately: true }],
      ...(opts.userId ? { userId: opts.userId } : {}),
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
    },
    select: {
      id: true,
      status: true,
      amount: true,
      createdAt: true,
      chargedImmediately: true,
      whopCheckoutId: true,
      user: { select: { email: true } },
      project: { select: { title: true } },
    },
    orderBy: { createdAt: "desc" },
    take: opts.limit ?? 200,
  });
  if (carts.length === 0) return result;
  result.examined = carts.length;

  const charged = carts.filter((c) => c.chargedImmediately);
  const index = charged.length
    ? await loadWhopCartPayments(new Date(Math.min(...charged.map((c) => c.createdAt.getTime())) - 60 * 60 * 1000))
    : null;
  if (charged.length && !index) result.whopUnreachable = true;

  for (const cart of charged) {
    if (!index) break;
    const hit = findCartPayment(index, cart);
    if (!hit) {
      result.unpaid.push(cart.id);
    } else if (hit.state === "in_flight") {
      result.inFlight.push(cart.id);
    } else if (hit.state === "refunded") {
      if (cart.status === "PENDING") {
        const closed = await db.pledge.updateMany({
          where: { id: cart.id, status: "PENDING", confirmationEmailSent: false },
          data: { status: "FAILED", lastFailureReason: WHOP_REFUNDED_REASON },
        });
        if (closed.count) result.refunded.push(cart.id);
      }
    } else {
      const done = await completePaidWhopPledge({ pledgeId: cart.id, paymentId: hit.paymentId, source: opts.source }).catch(
        (err): CompletePaidResult => ({ ok: false, error: String(err) })
      );
      if (!done.ok) {
        log.error({ pledgeId: cart.id, err: done.error, source: opts.source }, "Could not record a paid Whop cart");
      } else if (done.duplicateOf) {
        result.duplicates.push({
          pledgeId: cart.id,
          paymentId: hit.paymentId,
          amount: Number(cart.amount),
          duplicateOf: done.duplicateOf,
          backerEmail: cart.user?.email ?? null,
          projectTitle: cart.project?.title ?? null,
        });
      } else if (done.completed) {
        result.completed.push(cart.id);
      }
    }
  }

  // Save-card checkouts charge nothing, so there is no payment to find:
  // ask whether the card was saved. Each lookup pages Whop's setup
  // intents, so only recent carts, and only a few per run.
  const savedCardSince = Date.now() - SAVED_CARD_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const setups = carts
    .filter((c) => !c.chargedImmediately && c.status === "PENDING" && c.createdAt.getTime() >= savedCardSince)
    .slice(0, MAX_SAVED_CARD_LOOKUPS);
  for (const cart of setups) {
    try {
      const lookup = await resolveWhopSavedCard({
        checkoutConfigId: cart.whopCheckoutId as string,
        createdAfter: new Date(cart.createdAt.getTime() - 60 * 60 * 1000),
      });
      if (lookup.status !== "succeeded") continue;
      const commit = await commitWhopPledge({ pledgeId: cart.id, card: lookup.card, source: opts.source });
      if (commit.ok) result.cardsCommitted.push(cart.id);
      else log.error({ pledgeId: cart.id, err: commit.error }, "Could not commit a Whop cart whose card was saved");
    } catch (err) {
      log.warn({ pledgeId: cart.id, err: String(err) }, "Whop saved-card lookup failed; will retry next run");
    }
  }

  if (result.completed.length || result.cardsCommitted.length || result.duplicates.length || result.refunded.length) {
    log.info(
      {
        source: opts.source,
        completed: result.completed,
        cardsCommitted: result.cardsCommitted,
        duplicates: result.duplicates.map((d) => d.pledgeId),
        refunded: result.refunded,
      },
      "Settled Whop carts"
    );
  }
  return result;
}

/**
 * The platform-wide sweep: settle every unfinished Whop cart, and tell the
 * admins about any backer who was charged more than once.
 */
export async function sweepWhopCarts(source: string, lookbackDays?: number): Promise<SettleWhopCartsResult> {
  const result = await settleWhopCarts({ source, lookbackDays });
  if (result.duplicates.length > 0) {
    await alertAdmins({
      // A fixed title: the alert is throttled by it.
      title: "Whop charged a backer more than once",
      message:
        "These backers paid more than once for the same campaign. Each already has a recorded pledge, so the payments below were not counted. Refund each one in Whop (Payments, open the payment, Refund). The site closes the leftover cart by itself once Whop shows the refund.\n" +
        result.duplicates
          .slice(0, 25)
          .map(
            (d) =>
              `${d.backerEmail ?? "unknown backer"} · ${d.projectTitle ?? "campaign"} · $${d.amount.toFixed(2)} · Whop payment ${d.paymentId ?? "(id not reported)"} · cart ${d.pledgeId}`
          )
          .join("\n"),
      actionUrl: "/admin/settings",
      email: true,
      throttleKey: "whop-duplicate-payments",
      throttleMinutes: 12 * 60,
    }).catch(() => {});
  }
  return result;
}

/** Thrown when the backer has already paid for this campaign. */
export class WhopAlreadyPaidError extends Error {
  constructor(public readonly pledgeId: string) {
    super("You have already paid for this pledge.");
    this.name = "WhopAlreadyPaidError";
  }
}
