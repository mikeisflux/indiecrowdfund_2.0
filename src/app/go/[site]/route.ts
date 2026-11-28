import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/lib/logger";
import { getNetworkSite, networkOutboundUrl } from "@/lib/network/sites";

const log = logger.child({ module: "network-go" });

/**
 * GET /go/<site>?from=<host> — the click-through for the network banner.
 *
 * One hop on our origin so every click is counted in one place (the pm2
 * log line below; grep "network click") and the destination gets clean
 * utm_* attribution naming the site the banner was on. Unknown ids go
 * home rather than 404ing in a stranger's iframe.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ site: string }> }) {
  const { site: id } = await params;
  const site = getNetworkSite(id.toLowerCase());
  const home = process.env.NEXT_PUBLIC_APP_URL || "https://indiecrowdfund.com";
  if (!site) {
    return NextResponse.redirect(home, 302);
  }
  const from = req.nextUrl.searchParams.get("from");
  const dest = networkOutboundUrl(site, from);
  log.info(
    {
      site: site.id,
      from: from ? from.slice(0, 60) : null,
      referer: req.headers.get("referer")?.slice(0, 200) ?? null,
      ua: req.headers.get("user-agent")?.slice(0, 120) ?? null,
    },
    "network click"
  );
  return NextResponse.redirect(dest, { status: 302, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer-when-downgrade" } });
}
