import { NextRequest, NextResponse } from "next/server";
import { NETWORK_NAME, selectNetworkSites } from "@/lib/network/sites";

/**
 * GET /api/network/sites?exclude=&only=&adult=0
 *
 * The network as JSON, for a site that would rather draw the banner in
 * its own markup than frame ours. Same selection rules as the embed.
 * Public, cacheable, CORS-open; nothing here is secret.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const list = (k: string) => (sp.get(k) || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const origin = process.env.NEXT_PUBLIC_APP_URL || "https://indiecrowdfund.com";
  const from = sp.get("from");
  const sites = selectNetworkSites({ exclude: list("exclude"), only: list("only"), hideAdult: sp.get("adult") === "0" }).map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    tagline: s.tagline,
    blurb: s.blurb,
    audience: s.audience,
    colors: s.colors,
    adult: !!s.adult,
    clickUrl: `${origin}/go/${s.id}${from ? `?from=${encodeURIComponent(from.slice(0, 60))}` : ""}`,
  }));
  return NextResponse.json(
    { network: NETWORK_NAME, sites },
    {
      headers: {
        "Cache-Control": "public, max-age=300, s-maxage=300, stale-while-revalidate=3600",
        "Access-Control-Allow-Origin": "*",
      },
    }
  );
}
