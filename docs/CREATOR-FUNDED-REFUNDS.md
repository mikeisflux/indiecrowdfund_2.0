# Refunds after a campaign closes

While a campaign is running, a creator's refund comes out of campaign funds.
Once it closes (FUNDED / FAILED / CANCELLED, or the end date has passed) the
money is settled to the creator, so a refund is funded by the creator
instead. Code: `src/lib/payments/creator-funded-refund.ts`.

## The flow

1. The creator opens Issue Refund on a backer (IndieKit backer dialog) or
   approves a backer's refund request. The dialog says, before any button
   is pressed, that the amount will be charged to their chargeback
   protection card, names the card, and requires a ticked acknowledgement.
   Without a chargeable card (none, legacy, expired) the secure card form
   is shown inline and the button stays disabled.
2. Server: `startCreatorFundedRefund`. Checks the pledge is COMPLETED and
   the campaign closed, caps the amount at what is left to refund, checks
   the pledge's processor can refund it (before anything is charged), then
   creates a `CreatorFundedRefund` row (AWAITING_CARD).
3. The protection card is charged through the DivinityCoin vault token
   (`charge-saved-payment-method`, reconciliation key `cfr:<id>`,
   descriptor ICF REFUND). A decline leaves the row AWAITING_CARD with the
   reason; the creator gets a notification + email and the dialog shows
   the card form and a Retry button. Nothing retries on its own.
4. On success the backer is refunded through the pledge's own processor:
   DivinityCoin (`refundDcPledge`, across every charge on the pledge),
   Whop (`payments.refund`, partial via `partial_amount`), PayPal
   (capture refund, idempotent `PayPal-Request-Id`), PayPal Connect
   (`refundPayPalConnectCapture`). Stripe/NMI legacy pledges are refused
   up front ("handled by support").
5. If the processor refuses decisively, the card charge is reversed
   (`requestDcRefund`, purpose `creator-refund-reversal`) and the row is
   CHARGE_REVERSED. If the processor gives no clear answer, or the reversal
   fails, the row is NEEDS_REVIEW and admins are alerted; nothing more
   moves until an admin resolves it from the payouts dialog.
6. Bookkeeping: pledge → REFUNDED (full) with project totals and the
   reward slot unwound, or a partial `REFUND_ISSUED` activity; the
   `fundedByCreatorCard` flag on the activity; backer notification +
   email; creator notification + email naming the card and amount.

Admin-owned campaigns skip the card charge (same policy as chargeback
recoups: losses are written off, not charged).

## Payouts accounting

The listing math lowers a balance by less than a refund, because fees are
computed on effective revenue. The creator is charged the full refund, so
`CreatorFundedRefund.balanceCredit` records how much the refund lowered
`amountOwed` and `feesRetained` the rest (fees kept on the refunded
revenue). `loadRecoveredCredits` adds COMPLETED rows' `balanceCredit` to
the recovered credit, so:

- the DivinityCoin and Whop payout listings show the refund in Refund
  History, the credit under "Recovered from creator's card", and the
  Remaining figure unchanged by the refund;
- the settlement ceiling (DC POST) agrees with the listing;
- `recoverProject` does not open an OVERPAYMENT recoup for a refund the
  creator already paid for.

Whop's payout math now lives in `src/lib/payouts/whop-balance.ts` and the
Whop listing credits recoups and funded refunds the same way DC does.

Each campaign's payouts dialog has a "Refunds Funded by Creator's Card"
section listing every row, with Resolve controls for NEEDS_REVIEW.

## Tests

`src/lib/payouts/__tests__/refund-balance-impact.test.ts` pins the credit
math per processor and shows a fully paid-out DC campaign stays at a zero
remaining balance after a funded refund.
