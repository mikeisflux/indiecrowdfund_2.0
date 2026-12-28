import { db } from "@/lib/db";

// Checkout invites.
//
// A FAILED pledge is a checkout that never completed: the person wanted to
// back, the payment did not go through, and they are not a backer. From
// IndieKit's failed-checkouts list the creator can invite them to try
// again. The invite is recorded on the failed pledge's metadata and, while
// it is active, lets that one person check out on the campaign even after
// it has closed. They go through the ordinary pledge flow and get a fresh
// pledge; the failed one stays as the record of the first attempt.
//
// Nothing here opens a campaign that cannot settle a charge: a failed or
// cancelled campaign, an unfunded all-or-nothing one, or one on a
// withdrawn processor never takes an invited checkout.

export const CHECKOUT_INVITE_DAYS = 14;
/** Don't let a creator email the same person more than once a day. */
export const CHECKOUT_INVITE_RESEND_HOURS = 24;

export interface CheckoutInvite {
  sentAt: string;
  expiresAt: string;
  sentById: string;
  /** How many times this person has been invited for this pledge. */
  count: number;
}

export function readCheckoutInvite(metadata: unknown): CheckoutInvite | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = (metadata as Record<string, unknown>).checkoutInvite;
  if (!raw || typeof raw !== "object") return null;
  const inv = raw as Record<string, unknown>;
  if (typeof inv.sentAt !== "string" || typeof inv.expiresAt !== "string") return null;
  return {
    sentAt: inv.sentAt,
    expiresAt: inv.expiresAt,
    sentById: typeof inv.sentById === "string" ? inv.sentById : "",
    count: typeof inv.count === "number" ? inv.count : 1,
  };
}

export function isInviteActive(invite: CheckoutInvite | null, now: Date = new Date()): boolean {
  if (!invite) return false;
  const expires = new Date(invite.expiresAt).getTime();
  return Number.isFinite(expires) && expires > now.getTime();
}

export function canResendInvite(invite: CheckoutInvite | null, now: Date = new Date()): boolean {
  if (!invite) return true;
  const sent = new Date(invite.sentAt).getTime();
  if (!Number.isFinite(sent)) return true;
  return now.getTime() - sent >= CHECKOUT_INVITE_RESEND_HOURS * 60 * 60 * 1000;
}

export function buildCheckoutInvite(sentById: string, previous: CheckoutInvite | null, now: Date = new Date()): CheckoutInvite {
  return {
    sentAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + CHECKOUT_INVITE_DAYS * 24 * 60 * 60 * 1000).toISOString(),
    sentById,
    count: (previous?.count ?? 0) + 1,
  };
}

export interface InviteProjectShape {
  status: string;
  campaignType: string;
  paymentProcessor: string | null;
  goalAmount: unknown;
}

/**
 * Why this campaign cannot take an invited checkout, or null when it can.
 * Mirrors the "can the charge actually settle" rule the pre-order store
 * uses in the pledge API.
 */
export function inviteBlockedReason(project: InviteProjectShape, liveRaised: number): string | null {
  if (project.status !== "LIVE" && project.status !== "FUNDED") {
    return "This campaign did not fund (or was cancelled), so it can no longer take payments.";
  }
  if (project.paymentProcessor === "PAYPAL" || project.paymentProcessor === "PAYPAL_CONNECT") {
    return "This campaign ran on PayPal, which no longer accepts new payments.";
  }
  const canSettle =
    project.campaignType === "KEEP_IT_ALL" ||
    project.status === "FUNDED" ||
    liveRaised >= Number(project.goalAmount);
  if (!canSettle) {
    return "This all-or-nothing campaign has not reached its goal, so a new pledge could not be charged.";
  }
  return null;
}

/**
 * Does this person hold an active invite on this campaign? True only while
 * the invite is unexpired and they have not completed a pledge since it was
 * sent (one invite, one order).
 */
export async function hasActiveCheckoutInvite(userId: string, projectId: string, now: Date = new Date()): Promise<boolean> {
  const failed = await db.pledge.findMany({
    where: { userId, projectId, status: "FAILED", deletedAt: null },
    select: { metadata: true },
    take: 25,
  });
  const active = failed
    .map((p: { metadata: unknown }) => readCheckoutInvite(p.metadata))
    .filter((inv: CheckoutInvite | null): inv is CheckoutInvite => isInviteActive(inv, now));
  if (active.length === 0) return false;
  const earliest = active.reduce((min: string, inv: CheckoutInvite) => (inv.sentAt < min ? inv.sentAt : min), active[0].sentAt);
  const usedSince = await db.pledge.count({
    where: { userId, projectId, status: "COMPLETED", deletedAt: null, createdAt: { gte: new Date(earliest) } },
  });
  return usedSince === 0;
}
