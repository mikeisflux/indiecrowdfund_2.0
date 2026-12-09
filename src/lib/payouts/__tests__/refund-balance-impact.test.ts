import { describe, expect, it } from "vitest";
import { computeRefundBalanceImpact } from "../refund-balance-impact";
import { computeDcPayoutMath } from "../project-balance";
import { computeWhopPayoutMath } from "../whop-balance";

const base = {
  totalRaised: 1000,
  partialRefundTotal: 0,
  backerCount: 10,
  bankCountry: "US",
  platformFeeRate: 0.03,
};

describe("computeRefundBalanceImpact", () => {
  it("credits the creator exactly what a full DivinityCoin refund takes off their balance", () => {
    const before = computeDcPayoutMath({ ...base, amountSettled: 0, recoveredCredit: 0 }).amountOwed;
    const after = computeDcPayoutMath({ ...base, totalRaised: 900, backerCount: 9, amountSettled: 0, recoveredCredit: 0 }).amountOwed;
    const impact = computeRefundBalanceImpact({ ...base, processor: "DIVINITYCOIN", refundAmount: 100, isPartial: false });
    expect(impact.balanceCredit).toBeCloseTo(before - after, 2);
    expect(impact.balanceCredit + impact.feesRetained).toBeCloseTo(100, 2);
    // 3% + 3% + the $0.30 per-transaction fee on the refunded pledge.
    expect(impact.feesRetained).toBeCloseTo(6.3, 2);
  });

  it("treats a partial refund as a reduction of effective revenue", () => {
    const impact = computeRefundBalanceImpact({ ...base, processor: "DIVINITYCOIN", refundAmount: 40, isPartial: true });
    // No pledge disappears, so no per-transaction fee comes back: 6% of $40.
    expect(impact.feesRetained).toBeCloseTo(2.4, 2);
    expect(impact.balanceCredit).toBeCloseTo(37.6, 2);
  });

  it("uses the Whop rate card for Whop campaigns", () => {
    const before = computeWhopPayoutMath({ ...base, amountSettled: 0 }).amountOwed;
    const after = computeWhopPayoutMath({ ...base, totalRaised: 900, backerCount: 9, amountSettled: 0 }).amountOwed;
    const impact = computeRefundBalanceImpact({ ...base, processor: "WHOP", refundAmount: 100, isPartial: false });
    expect(impact.balanceCredit).toBeCloseTo(before - after, 2);
    expect(impact.feesRetained).toBeCloseTo(3.5 + 0.37 + 3, 2);
  });

  it("keeps PayPal fees on the refunded revenue", () => {
    const impact = computeRefundBalanceImpact({ ...base, processor: "PAYPAL", refundAmount: 100, isPartial: false });
    expect(impact.feesRetained).toBeCloseTo(3.49 + 0.49 + 3, 2);
    expect(impact.balanceCredit).toBeCloseTo(100 - impact.feesRetained, 2);
  });

  it("credits the whole refund for processors with no payout math", () => {
    const impact = computeRefundBalanceImpact({ ...base, processor: "STRIPE", refundAmount: 25, isPartial: false });
    expect(impact).toEqual({ balanceCredit: 25, feesRetained: 0 });
  });

  it("never credits more than was charged, and nothing for a zero refund", () => {
    expect(computeRefundBalanceImpact({ ...base, processor: "DIVINITYCOIN", refundAmount: 0, isPartial: false })).toEqual({ balanceCredit: 0, feesRetained: 0 });
    const impact = computeRefundBalanceImpact({ ...base, processor: "DIVINITYCOIN", refundAmount: 100, isPartial: false });
    expect(impact.balanceCredit).toBeLessThanOrEqual(100);
    expect(impact.balanceCredit).toBeGreaterThan(0);
  });

  it("leaves the DivinityCoin balance level once the credit is applied", () => {
    // Paid out in full, then a $100 refund funded by the creator's card.
    const settled = computeDcPayoutMath({ ...base, amountSettled: 0, recoveredCredit: 0 }).amountOwed;
    const impact = computeRefundBalanceImpact({ ...base, processor: "DIVINITYCOIN", refundAmount: 100, isPartial: false });
    const afterRefund = computeDcPayoutMath({
      ...base,
      totalRaised: 900,
      backerCount: 9,
      amountSettled: settled,
      recoveredCredit: impact.balanceCredit,
    });
    expect(afterRefund.remainingAmount).toBeCloseTo(0, 2);
  });
});
