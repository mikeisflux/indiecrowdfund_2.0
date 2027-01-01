import { redirect } from "next/navigation";

// The "your pledge payment didn't go through" email links here. The card
// is replaced on the pledge page itself, so send the backer there with the
// update-card dialog open.
export default async function RetryPaymentPage({ params }: { params: Promise<{ pledgeId: string }> }) {
  const { pledgeId } = await params;
  redirect(`/dashboard/pledges/${encodeURIComponent(pledgeId)}?updateCard=1`);
}
