import { NetworkBanner } from "./network-banner";
import { selectNetworkSites } from "@/lib/network/sites";

/**
 * The network strip as IndieCrowdfund shows it on its own pages: the site's
 * theme tokens (so it follows light/dark), IndieCrowdfund left out, clicks
 * attributed to us. Used by the shared footer and dropped at the foot of
 * the pages that have no footer (campaign pages, Discover).
 */
export const ICF_NETWORK_PALETTE = {
  bg: "hsl(var(--card))",
  fg: "hsl(var(--card-foreground))",
  muted: "hsl(var(--muted-foreground))",
  border: "hsl(var(--border))",
  chip: "hsl(var(--muted) / 0.5)",
};

export function NetworkStrip({ className }: { className?: string }) {
  return (
    <div className={className}>
      <NetworkBanner
        sites={selectNetworkSites({ exclude: ["indiecrowdfund"] })}
        layout="strip"
        palette={ICF_NETWORK_PALETTE}
        from="indiecrowdfund"
      />
    </div>
  );
}
