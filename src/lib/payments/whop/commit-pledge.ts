import { commitDcPledge, type CommitDcPledgeResult } from "@/lib/payments/divinitycoin/commit-pledge";
import type { WhopSavedCard } from "./saved-cards";

/**
 * Commit an All-or-Nothing pledge whose card was saved on Whop: store the
 * card tokens, count the pledge toward the goal, claim reward and add-on
 * slots, assign the backer number and send the confirmation email. The
 * pledge stays PENDING; the funded-campaign cron charges it.
 *
 * The bookkeeping is the same as for a Divinity Payments saved card and is
 * shared with it, including the compare-and-set on confirmationEmailSent
 * that makes the browser confirm and the webhook safe to run together.
 */
export async function commitWhopPledge(input: {
  pledgeId: string;
  card: WhopSavedCard;
  source: string;
}): Promise<{ ok: false; error: string } | CommitDcPledgeResult> {
  return commitDcPledge({
    pledgeId: input.pledgeId,
    source: input.source,
    whop: {
      paymentMethodId: input.card.paymentMethodId,
      memberId: input.card.memberId,
      setupIntentId: input.card.setupIntentId,
    },
  });
}
