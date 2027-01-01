import { NextResponse } from "next/server";
import { isWhopRoutingOn, WHOP_SUPPORTS_SAVED_CARD } from "@/lib/payments/processor-policy";

export const dynamic = "force-dynamic";

/**
 * Whether new payments on Divinity Payments campaigns are currently being
 * taken through Whop. Public and read-only: the campaign builder uses it to
 * show creators the fees that will actually apply.
 */
export async function GET() {
  return NextResponse.json({
    whopRouting: await isWhopRoutingOn(),
    whopSavesCards: WHOP_SUPPORTS_SAVED_CARD,
  });
}
