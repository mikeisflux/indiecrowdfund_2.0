/**
 * The Whop webhook's old address. The webhook saved in the Whop dashboard
 * pointed here while the handler lived at /api/webhooks/whop, so every
 * delivery missed and Whop switched the webhook off. Both addresses now
 * reach the same handler.
 */
export { POST } from "@/app/api/webhooks/whop/route";

export const dynamic = "force-dynamic";
