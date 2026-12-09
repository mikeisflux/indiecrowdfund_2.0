import { db } from "@/lib/db";
import { calculateInternationalFees } from "@/lib/payouts/international-fees";
import { computeDcPayoutMath, loadPlatformFeeRate } from "@/lib/payouts/project-balance";
import { computeWhopPayoutMath } from "@/lib/payouts/whop-balance";

/**
 * What a refund does to the creator's payout balance.
 *
 * After a campaign closes, a refund the creator funds from their protection
 * card must leave the payout ledger where it was: the creator paid the
 * backer back out of pocket, so the platform owes them neither more nor
 * less than before. But the listing math lowers the balance by less than the
 * refund — fees are computed on effective revenue, so refunding $100 drops
 * the balance by $100 minus the fees that revenue carried. The creator is
 * charged the full refund; the part that lowered the balance is credited
 * back (balanceCredit) and the rest is the fees kept on the refunded
 * revenue (feesRetained), the normal outcome of a refund anywhere.
 *
 * Pure arithmetic in computeRefundBalanceImpact; the loader below gathers
 * the inputs the way each processor's payouts listing does.
 */

export interface RefundImpactInput {
  processor: string;
  totalRaised: number;
  partialRefundTotal: number;
  backerCount: number;
  bankCountry: string | null | undefined;
  platformFeeRate: number;
  refundAmount: number;
  isPartial: boolean;
}

export interface RefundBalanceImpact {
  /** How much the refund lowers amountOwed; credited back since the creator paid it. */
  balanceCredit: number;
  /** refundAmount − balanceCredit: processor + platform fees kept on the refunded revenue. */
  feesRetained: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

// PayPal Advanced Checkout fee passed through to the creator, matching the
// admin PayPal payout route.
const PAYPAL_FEE_RATE = 0.0349;
const PAYPAL_FEE_FIXED = 0.49;

function amountOwedFor(i: RefundImpactInput, totalRaised: number, partialRefundTotal: number, backerCount: number): number | null {
  switch (i.processor) {
    case "DIVINITYCOIN":
      return computeDcPayoutMath({
        totalRaised,
        partialRefundTotal,
        backerCount,
        bankCountry: i.bankCountry,
        platformFeeRate: i.platformFeeRate,
        amountSettled: 0,
        recoveredCredit: 0,
      }).amountOwed;
    case "WHOP":
      return computeWhopPayoutMath({
        totalRaised,
        partialRefundTotal,
        backerCount,
        bankCountry: i.bankCountry,
        platformFeeRate: i.platformFeeRate,
        amountSettled: 0,
      }).amountOwed;
    case "PAYPAL":
    case "PAYPAL_CONNECT": {
      const gross = r2(totalRaised - partialRefundTotal);
      const paypalFee = r2(gross * PAYPAL_FEE_RATE + PAYPAL_FEE_FIXED * backerCount);
      const platformFee = r2(gross * i.platformFeeRate);
      const net = r2(gross - paypalFee - platformFee);
      const intl = calculateInternationalFees(i.bankCountry, net);
      return r2(net - intl.totalInternationalFees);
    }
    default:
      // Legacy processors with no payout listing: the refund is taken at
      // face value and the creator is credited the whole of it.
      return null;
  }
}

export function computeRefundBalanceImpact(i: RefundImpactInput): RefundBalanceImpact {
  const refund = r2(i.refundAmount);
  if (refund <= 0) return { balanceCredit: 0, feesRetained: 0 };

  const before = amountOwedFor(i, i.totalRaised, i.partialRefundTotal, i.backerCount);
  if (before === null) return { balanceCredit: refund, feesRetained: 0 };

  const after = i.isPartial
    ? amountOwedFor(i, i.totalRaised, r2(i.partialRefundTotal + refund), i.backerCount)
    : amountOwedFor(i, r2(i.totalRaised - refund), i.partialRefundTotal, Math.max(0, i.backerCount - 1));
  const drop = r2((before ?? 0) - (after ?? 0));

  // Never credit more than was charged, never less than nothing.
  const balanceCredit = Math.min(refund, Math.max(0, drop));
  return { balanceCredit, feesRetained: r2(refund - balanceCredit) };
}

/**
 * The project's current ledger inputs, read the way the payouts listings
 * read them, so the impact is measured against the same numbers the admin
 * sees. Call BEFORE the pledge flips to REFUNDED / the partial-refund
 * activity is written.
 */
export async function loadRefundImpactInputs(projectId: string): Promise<Omit<RefundImpactInput, "refundAmount" | "isPartial"> | null> {
  const project = await db.project.findFirst({
    where: { id: projectId, deletedAt: null },
    select: {
      paymentProcessor: true,
      creator: {
        select: {
          divinityCoinBankAccount: { select: { bankCountry: true } },
          whopBankAccount: { select: { bankCountry: true } },
          paypalBankAccount: { select: { bankCountry: true } },
        },
      },
    },
  });
  if (!project) return null;

  const [pledgeAgg, refundActivities, platformFeeRate] = await Promise.all([
    db.pledge.aggregate({
      where: { projectId, status: "COMPLETED", deletedAt: null },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    db.fulfillmentActivity.findMany({
      where: { projectId, type: "REFUND_ISSUED" },
      select: { metadata: true },
    }),
    loadPlatformFeeRate(),
  ]);

  let partialRefundTotal = 0;
  for (const a of refundActivities) {
    const meta = a.metadata as { isPartialRefund?: boolean; refundAmount?: number | string } | null;
    if (meta?.isPartialRefund) partialRefundTotal = r2(partialRefundTotal + Number(meta.refundAmount || 0));
  }

  const processor = project.paymentProcessor;
  const bankCountry =
    processor === "WHOP"
      ? project.creator.whopBankAccount?.bankCountry
      : processor === "PAYPAL" || processor === "PAYPAL_CONNECT"
        ? project.creator.paypalBankAccount?.bankCountry
        : project.creator.divinityCoinBankAccount?.bankCountry;

  return {
    processor,
    totalRaised: Number(pledgeAgg._sum.amount || 0),
    partialRefundTotal,
    backerCount: pledgeAgg._count._all,
    bankCountry,
    platformFeeRate,
  };
}
