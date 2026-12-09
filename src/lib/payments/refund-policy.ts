/**
 * Refund policy: while a campaign is running, a creator's refund comes out
 * of campaign funds. Once it closes (funded/failed/cancelled, or its end
 * date has passed), payouts are computed from completed pledges and settled
 * to the creator, so a refund can no longer come out of campaign funds.
 *
 * Closed campaigns are not a dead end: the creator can still refund, with
 * the amount charged to their chargeback protection card first and the
 * backer refunded second (src/lib/payments/creator-funded-refund.ts). This
 * module only decides which of the two paths a refund takes.
 */

export interface RefundWindowProject {
  status: string;
  endDate: Date | string | null;
}

/** True when the campaign is over and creator-initiated refunds are closed. */
export function isCampaignClosedForRefunds(project: RefundWindowProject): boolean {
  if (project.status !== "LIVE") {
    // FUNDED / FAILED / CANCELLED are all past the finish line. Pre-live
    // states (DRAFT/SUBMITTED/APPROVED) can't have completed pledges to
    // refund, so treating them as closed is harmless and safe.
    return true;
  }
  if (project.endDate && new Date(project.endDate).getTime() <= Date.now()) {
    // Still marked LIVE but the clock ran out — payout math already
    // treats these as payable (see /api/admin/payouts/* queries), so
    // refunds must stop at the same moment.
    return true;
  }
  return false;
}

export const CLOSED_CAMPAIGN_REFUND_MESSAGE =
  "This campaign has ended, so a refund no longer comes out of campaign funds. " +
  "It is charged to your chargeback protection card first and then sent to the backer. " +
  "Confirm the card charge to continue.";

/** Sent when a post-close refund arrives without the creator's acknowledgement. */
export const CARD_ACKNOWLEDGEMENT_REQUIRED_MESSAGE =
  "Because this campaign has ended, the refund amount will be charged to your chargeback protection card " +
  "before the backer is refunded. Tick the acknowledgement to continue.";
