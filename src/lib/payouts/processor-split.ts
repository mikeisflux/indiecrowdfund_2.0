import { db } from "@/lib/db";
import { encrypt, decrypt } from "@/lib/encryption";
import { logger } from "@/lib/logger";
import { readWhopPayments } from "@/lib/payments/whop/refunds";

const log = logger.child({ module: "payout-processor-split" });

/**
 * A campaign's money split by the processor that actually collected it.
 *
 * A campaign used to have one processor, so "total raised" was one number
 * on one payout page. With payment routing, a Divinity Payments campaign
 * also takes money through Whop: whole pledges placed after the switch, and
 * add-ons / upgrades / balances paid on older pledges. Each payout page
 * pays creators out of one processor's balance, so each must count only the
 * money that processor holds.
 *
 *   whop   money collected through Whop  -> Admin > Payouts > Whop
 *   other  money collected by the pledge's own processor (everything else)
 */

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface RailTotals {
  /** Dollars from COMPLETED pledges, before partial refunds. */
  raised: number;
  /** Pledges whose checkout was on this rail. */
  backers: number;
  /** Separate card transactions on this rail (per-transaction fees). */
  transactions: number;
  /** Partial refunds that did not change the pledge amount. */
  partialRefunds: number;
}

export interface ProjectRailTotals {
  whop: RailTotals;
  other: RailTotals;
}

const emptyRail = (): RailTotals => ({ raised: 0, backers: 0, transactions: 0, partialRefunds: 0 });
export const emptyProjectRails = (): ProjectRailTotals => ({ whop: emptyRail(), other: emptyRail() });

export interface SplitPledge {
  amount: unknown;
  paymentProcessor: string;
  metadata: unknown;
}

/**
 * Cents of this pledge's amount that Whop collected.
 *
 * `decreaseRefundedCents` is what was already sent back from the pledge's
 * Whop add-on payments by an order decrease. A decrease lowers the pledge
 * amount, so the refunded part must leave the Whop share too.
 */
export function whopShareCents(pledge: SplitPledge, decreaseRefundedCents = 0): number {
  const amountCents = Math.round(Number(pledge.amount) * 100);
  if (pledge.paymentProcessor === "WHOP") return amountCents;
  const extras = readWhopPayments(pledge.metadata).reduce((sum, p) => sum + p.amountCents, 0);
  return Math.max(0, Math.min(amountCents, extras - decreaseRefundedCents));
}

/** Pure split of one project's pledges and partial refunds. Exported for tests. */
export function splitProjectRails(
  pledges: (SplitPledge & { id: string })[],
  decreaseRefundedByPledge: Map<string, number>,
  partialRefunds: { amount: number; whopAmount: number }[]
): ProjectRailTotals {
  const rails = emptyProjectRails();
  let whopCents = 0;
  let otherCents = 0;
  for (const pledge of pledges) {
    const amountCents = Math.round(Number(pledge.amount) * 100);
    const whop = whopShareCents(pledge, decreaseRefundedByPledge.get(pledge.id) ?? 0);
    whopCents += whop;
    otherCents += amountCents - whop;
    const extraPayments = readWhopPayments(pledge.metadata).length;
    if (pledge.paymentProcessor === "WHOP") {
      rails.whop.backers += 1;
      rails.whop.transactions += 1 + extraPayments;
    } else {
      rails.other.backers += 1;
      rails.other.transactions += 1;
      rails.whop.transactions += extraPayments;
    }
  }
  rails.whop.raised = whopCents / 100;
  rails.other.raised = otherCents / 100;
  for (const refund of partialRefunds) {
    const whop = Math.max(0, Math.min(refund.amount, refund.whopAmount));
    rails.whop.partialRefunds = r2(rails.whop.partialRefunds + whop);
    rails.other.partialRefunds = r2(rails.other.partialRefunds + (refund.amount - whop));
  }
  return rails;
}

/** The split for each project, from its COMPLETED pledges and partial refunds. */
export async function loadProjectRailTotals(projectIds: string[]): Promise<Map<string, ProjectRailTotals>> {
  const out = new Map<string, ProjectRailTotals>();
  if (projectIds.length === 0) return out;

  const [pledges, activities] = await Promise.all([
    db.pledge.findMany({
      where: { projectId: { in: projectIds }, status: "COMPLETED", deletedAt: null },
      select: { id: true, projectId: true, amount: true, paymentProcessor: true, metadata: true },
    }),
    db.fulfillmentActivity.findMany({
      where: { projectId: { in: projectIds }, type: "REFUND_ISSUED" },
      select: { projectId: true, metadata: true },
    }),
  ]);

  // Order decreases refunded from a Whop add-on payment on a pledge that
  // another processor holds. Only those pledges need the ledger lookup.
  const mixedPledgeIds = pledges
    .filter((p) => p.paymentProcessor !== "WHOP" && readWhopPayments(p.metadata).length > 0)
    .map((p) => p.id);
  const decreaseRefunded = new Map<string, number>();
  if (mixedPledgeIds.length > 0) {
    const ledger = await db.divinityCoinTransaction.findMany({
      where: { pledgeId: { in: mixedPledgeIds }, type: "REFUND" },
      select: { pledgeId: true, amount: true, metadata: true },
    });
    for (const row of ledger as { pledgeId: string | null; amount: unknown; metadata: string | null }[]) {
      if (!row.pledgeId || !row.metadata) continue;
      let meta: { processor?: string; purpose?: string };
      try {
        meta = JSON.parse(row.metadata);
      } catch {
        continue;
      }
      if (meta.processor !== "WHOP" || meta.purpose !== "pledge-decrease") continue;
      const cents = Math.round(Math.abs(Number(row.amount)) * 100);
      decreaseRefunded.set(row.pledgeId, (decreaseRefunded.get(row.pledgeId) ?? 0) + cents);
    }
  }

  for (const projectId of projectIds) {
    const own = pledges.filter((p) => p.projectId === projectId);
    const partials: { amount: number; whopAmount: number }[] = [];
    for (const activity of activities as { projectId: string; metadata: unknown }[]) {
      if (activity.projectId !== projectId) continue;
      const meta = activity.metadata as Record<string, unknown> | null;
      if (!meta?.isPartialRefund) continue;
      const amount = Number(meta.refundAmount || 0);
      if (!(amount > 0)) continue;
      // New rows say how much of the refund came out of Whop. Older rows
      // only name one processor, which took all of it.
      const whopAmount =
        typeof meta.whopAmount === "number" ? meta.whopAmount : meta.processor === "WHOP" ? amount : 0;
      partials.push({ amount, whopAmount });
    }
    out.set(projectId, splitProjectRails(own, decreaseRefunded, partials));
  }
  return out;
}

/**
 * Projects that have money on Whop although the campaign itself is set to
 * another processor. These belong on the Whop payouts page too.
 */
export async function projectIdsWithWhopMoney(): Promise<string[]> {
  const rows = await db.$queryRaw<{ projectId: string }[]>`
    SELECT DISTINCT p."projectId"
    FROM "Pledge" p
    WHERE p."deletedAt" IS NULL
      AND p."status" = 'COMPLETED'
      AND (p."paymentProcessor" = 'WHOP' OR jsonb_exists(p."metadata"::jsonb, 'whopPayments'))
  `;
  return rows.map((r) => r.projectId);
}

/**
 * The creator's Whop payout bank account, creating it from the bank details
 * they already saved for Divinity Payments when they have never saved one
 * for Whop. Same person, same account: they should not have to re-enter it
 * because the platform changed processors. The copy is unverified, like any
 * newly saved account, and the creator can replace it at any time.
 *
 * Returns null when the creator has no bank details on file at all.
 */
export async function ensureWhopBankAccount(userId: string): Promise<{ id: string; copied: boolean } | null> {
  const existing = await db.whopBankAccount.findUnique({ where: { userId }, select: { id: true } });
  if (existing) return { id: existing.id, copied: false };

  const source = await db.divinityCoinBankAccount.findUnique({ where: { userId } });
  if (!source) return null;

  // Whop stores one account-holder field; Divinity Payments stores the name
  // split (newer rows) or combined (older rows).
  let holderEncrypted = source.accountHolderEncrypted;
  if (source.accountHolderFirstNameEncrypted || source.accountHolderLastNameEncrypted) {
    try {
      const first = source.accountHolderFirstNameEncrypted ? decrypt(source.accountHolderFirstNameEncrypted) : "";
      const last = source.accountHolderLastNameEncrypted ? decrypt(source.accountHolderLastNameEncrypted) : "";
      const full = `${first} ${last}`.trim();
      if (full) holderEncrypted = encrypt(full);
    } catch (err) {
      log.error({ userId, err: String(err) }, "could not read the account holder name while copying bank details to Whop");
    }
  }
  if (!holderEncrypted) return null;

  try {
    const created = await db.whopBankAccount.create({
      data: {
        userId,
        bankNameEncrypted: source.bankNameEncrypted,
        accountHolderEncrypted: holderEncrypted,
        accountNumberEncrypted: source.accountNumberEncrypted,
        routingNumberEncrypted: source.routingNumberEncrypted,
        bankCountry: source.bankCountry,
        payoutPhoneEncrypted: source.payoutPhoneEncrypted,
        billingLine1Encrypted: source.billingLine1Encrypted,
        billingLine2Encrypted: source.billingLine2Encrypted,
        billingCityEncrypted: source.billingCityEncrypted,
        billingStateEncrypted: source.billingStateEncrypted,
        billingZipEncrypted: source.billingZipEncrypted,
        billingCountryEncrypted: source.billingCountryEncrypted,
        bankNameDisplay: source.bankNameDisplay,
        accountLastFour: source.accountLastFour,
        accountType: source.accountType,
        isVerified: source.isVerified,
        verifiedAt: source.verifiedAt,
      },
      select: { id: true },
    });
    log.info({ userId, whopBankAccountId: created.id }, "copied Divinity Payments bank details to the Whop payout account");
    return { id: created.id, copied: true };
  } catch (err) {
    // userId is unique: a concurrent request created it first.
    const again = await db.whopBankAccount.findUnique({ where: { userId }, select: { id: true } });
    if (again) return { id: again.id, copied: false };
    log.error({ userId, err: String(err) }, "could not copy bank details to the Whop payout account");
    return null;
  }
}
