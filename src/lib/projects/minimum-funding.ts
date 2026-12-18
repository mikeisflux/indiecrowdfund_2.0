/**
 * Minimum share of the goal a campaign must reach to be paid out. Below
 * this, every pledge is refunded whether the campaign was All-or-Nothing
 * or Keep-It-All: the fixed costs of processing, paying out and
 * supporting fulfilment exceed what such a campaign raises. Stated in the
 * Terms of Service (section 6, "Minimum funding level") and repeated in the
 * Creator Agreement, the Creator Handbook, the FAQ and the campaign
 * builder's goal field, all of which read this constant.
 *
 * Kept free of server imports so client components can show the number.
 */
export const MIN_FUNDING_RATIO = 0.6;

/** "60%" */
export const MIN_FUNDING_PERCENT = `${Math.round(MIN_FUNDING_RATIO * 100)}%`;

export function meetsMinimumFunding(currentAmount: unknown, goalAmount: unknown): boolean {
  const goal = Number(goalAmount);
  if (!goal || goal <= 0) return true;
  return Number(currentAmount) >= goal * MIN_FUNDING_RATIO;
}

/** Dollars a campaign with this goal must raise to be paid out. */
export function minimumFundingAmount(goalAmount: unknown): number {
  const goal = Number(goalAmount);
  if (!goal || goal <= 0) return 0;
  return Math.ceil(goal * MIN_FUNDING_RATIO);
}
