import { calculateInternationalFees } from "@/lib/payouts/international-fees";
import { applyRecoveredCredits } from "@/lib/payouts/project-balance";

// The one place the Whop payout math lives. The admin payouts listing and
// the creator-funded refund accounting both need "what does this creator
// still have coming" and they must agree to the cent.
//
// Whop's effective per-transaction fee is 3.5% + $0.37 (US cards), not a
// flat 3%. Per-payment breakdown from Whop's Activity feed: 2.7% payment
// processing + 0.8% orchestration + $0.30 fixed card + $0.07 fraud
// prevention. International cards add ~1% currency conversion + $0.03 3D
// Secure; tax-collected jurisdictions add the Whop tax service fee. This is
// the baseline; the surcharges are tracked separately if exposed later.
export const WHOP_FEE_RATE = 0.035;
export const WHOP_PER_TRANSACTION_FEE = 0.37;

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface WhopPayoutMathInput {
  /** Sum of COMPLETED pledge amounts (REFUNDED / CHARGEBACK excluded). */
  totalRaised: number;
  /** Partial refunds issued (REFUND_ISSUED activities flagged partial). */
  partialRefundTotal: number;
  /** COMPLETED pledge count — drives the per-transaction fee. */
  backerCount: number;
  bankCountry: string | null | undefined;
  /** Platform fee as a fraction (0.03 = 3%). */
  platformFeeRate: number;
  /** Sum of COMPLETED settlements already paid to the creator. */
  amountSettled: number;
  /** Money the creator already paid back from their card (charged recoups, funded refunds). */
  recoveredCredit?: number;
  writtenOffCredit?: number;
}

export interface WhopPayoutMath {
  effectiveRevenue: number;
  processorFee: number;
  perTransactionFee: number;
  partnerFee: number;
  platformFee: number;
  bankCountry: string;
  isInternational: boolean;
  wireFee: number;
  currencyConversionFee: number;
  totalFees: number;
  amountOwed: number;
  amountSettled: number;
  recoveredCredit: number;
  /** Positive = still to pay the creator; negative = creator owes back. */
  remainingAmount: number;
}

export function computeWhopPayoutMath(i: WhopPayoutMathInput): WhopPayoutMath {
  const effectiveRevenue = r2(i.totalRaised - i.partialRefundTotal);
  const processorFee = r2(effectiveRevenue * WHOP_FEE_RATE + i.backerCount * WHOP_PER_TRANSACTION_FEE);
  const perTransactionFee = r2(i.backerCount * WHOP_PER_TRANSACTION_FEE);
  const partnerFee = processorFee;
  const platformFee = r2(effectiveRevenue * i.platformFeeRate);
  const platformAndProcessorFees = r2(partnerFee + platformFee);

  // International wire surcharges apply to the post-platform-fee subtotal so
  // the FX margin isn't pyramided on top of our cut.
  const subtotalAfterPlatformFees = r2(effectiveRevenue - platformAndProcessorFees);
  const intl = calculateInternationalFees(i.bankCountry, subtotalAfterPlatformFees);
  const totalFees = r2(platformAndProcessorFees + intl.totalInternationalFees);
  const amountOwed = r2(effectiveRevenue - totalFees);
  const credit = applyRecoveredCredits(r2(amountOwed - i.amountSettled), i.recoveredCredit ?? 0, i.writtenOffCredit ?? 0);

  return {
    effectiveRevenue,
    processorFee,
    perTransactionFee,
    partnerFee,
    platformFee,
    bankCountry: intl.bankCountry,
    isInternational: intl.isInternational,
    wireFee: intl.wireFee,
    currencyConversionFee: intl.currencyConversionFee,
    totalFees,
    amountOwed,
    amountSettled: i.amountSettled,
    recoveredCredit: credit.applied,
    remainingAmount: credit.remaining,
  };
}
