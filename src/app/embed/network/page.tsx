import type { Metadata } from "next";
import { headers } from "next/headers";
import { NetworkBanner, networkPalette, type NetworkLayout } from "@/components/network/network-banner";
import { networkSiteForHost, selectNetworkSites } from "@/lib/network/sites";
import { EmbedAutoHeight } from "../[vanityname]/[slug]/auto-height";

/**
 * The network banner as other sites frame it.
 *
 * Chrome-less (HideOnEmbed strips our header and widgets on /embed/*), and
 * the proxy opens frame-ancestors on this path. It reads no session and
 * takes no input: every link breaks out to /go/<site> on our origin in a
 * new tab.
 *
 * Query:
 *   layout=strip|grid|spotlight   default strip
 *   theme=dark|light              default dark
 *   exclude=a,b                   site ids to leave out; defaults to the
 *                                 host site worked out from the Referer
 *   only=a,b                      show just these, in this order
 *   adult=0                       leave out the 18+ sites (all show by default)
 *   from=<id or host>             utm_source; defaults to the Referer host
 *   rotate=<seconds>              spotlight dwell time
 *   heading=0                     hide the "More from the…" label
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
  title: "Divinity Comics network",
};

type Search = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function list(v: string | string[] | undefined): string[] {
  const s = first(v);
  return s ? s.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean) : [];
}

export default async function NetworkEmbedPage({ searchParams }: { searchParams: Promise<Search> }) {
  const sp = await searchParams;
  const h = await headers();

  let refHost: string | null = null;
  try {
    const ref = h.get("referer");
    if (ref) refHost = new URL(ref).hostname;
  } catch {
    refHost = null;
  }
  const hostSite = networkSiteForHost(refHost);

  const layoutParam = first(sp.layout);
  const layout: NetworkLayout = layoutParam === "grid" || layoutParam === "spotlight" ? layoutParam : "strip";
  const palette = networkPalette(first(sp.theme));
  const explicitExclude = list(sp.exclude);
  const exclude = explicitExclude.length > 0 ? explicitExclude : hostSite ? [hostSite.id] : [];
  const sites = selectNetworkSites({
    exclude,
    only: list(sp.only),
    hideAdult: first(sp.adult) === "0" || first(sp.adult) === "false",
  });
  const from = (first(sp.from) || hostSite?.id || refHost || "embed").slice(0, 60);
  const rotate = Math.min(60, Math.max(3, Number(first(sp.rotate)) || 7));
  const heading = first(sp.heading) !== "0";

  const origin = process.env.NEXT_PUBLIC_APP_URL || "https://indiecrowdfund.com";

  return (
    <div style={{ background: "transparent" }}>
      <EmbedAutoHeight />
      <style>{`html,body{margin:0;background:transparent}`}</style>
      <NetworkBanner
        sites={sites}
        layout={layout}
        palette={palette}
        from={from}
        linkBase={origin}
        heading={heading}
        rotateSeconds={rotate}
        newTab
      />
    </div>
  );
}
