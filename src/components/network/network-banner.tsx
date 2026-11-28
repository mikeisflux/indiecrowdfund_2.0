import { NETWORK_NAME, type NetworkSite } from "@/lib/network/sites";
import { SiteMark } from "./site-mark";
import { NetworkSpotlight } from "./network-spotlight";

/**
 * The network ad banner, three layouts, one data source.
 *
 * Renders on the server with inline styles only: it is served inside other
 * people's pages (the /embed/network iframe) where none of our CSS exists,
 * and in our own footer where it must follow the site theme. So every
 * colour comes in through `palette`, never from a class.
 *
 *   strip     one row of site chips, scrolls sideways on narrow screens
 *   grid      cards with a blurb, for footers and sidebars
 *   spotlight one site at a time with a call to action, rotating (client)
 *
 * Links go through /go/<site> so each click is attributed and logged.
 */
export type NetworkLayout = "strip" | "grid" | "spotlight";

export interface NetworkPalette {
  bg: string;
  fg: string;
  muted: string;
  border: string;
  chip: string;
}

export const NETWORK_PALETTES: Record<"dark" | "light", NetworkPalette> = {
  dark: { bg: "#0c0e12", fg: "#fafafa", muted: "#8b93a3", border: "#22262e", chip: "#15181f" },
  light: { bg: "#ffffff", fg: "#141821", muted: "#5b6475", border: "#e3e6ec", chip: "#f6f7f9" },
};

export function networkPalette(theme: string | null | undefined): NetworkPalette {
  return theme === "light" ? NETWORK_PALETTES.light : NETWORK_PALETTES.dark;
}

export interface NetworkBannerProps {
  sites: NetworkSite[];
  layout?: NetworkLayout;
  palette?: NetworkPalette;
  /** utm_source for the outbound links (the host site's id or hostname). */
  from?: string | null;
  /** Prefix for /go links: "" on our own origin, the absolute origin in embeds. */
  linkBase?: string;
  /** Show the "More from the …" heading. */
  heading?: boolean;
  /** Seconds per site in the spotlight layout. */
  rotateSeconds?: number;
  /** Open links in a new tab (true inside iframes). */
  newTab?: boolean;
}

const FONT = 'Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

export function goHref(linkBase: string, site: NetworkSite, from?: string | null): string {
  const q = from ? `?from=${encodeURIComponent(from)}` : "";
  return `${linkBase}/go/${site.id}${q}`;
}

export function NetworkBanner({
  sites,
  layout = "strip",
  palette = NETWORK_PALETTES.dark,
  from,
  linkBase = "",
  heading = true,
  rotateSeconds = 7,
  newTab = false,
}: NetworkBannerProps) {
  if (sites.length === 0) return null;
  const target = newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};

  if (layout === "spotlight") {
    return (
      <NetworkSpotlight
        sites={sites.map((s) => ({ ...s, href: goHref(linkBase, s, from) }))}
        palette={palette}
        rotateSeconds={rotateSeconds}
        newTab={newTab}
      />
    );
  }

  if (layout === "grid") {
    return (
      <div
        style={{
          background: palette.bg,
          color: palette.fg,
          border: `1px solid ${palette.border}`,
          borderRadius: 14,
          padding: 18,
          fontFamily: FONT,
          display: "flex",
          flexDirection: "column",
          gap: 14,
          boxSizing: "border-box",
        }}
      >
        {heading && (
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
            <span style={{ fontSize: 15, fontWeight: 800 }}>More from the {NETWORK_NAME}</span>
            <span style={{ fontSize: 11, color: palette.muted }}>Made by the same people</span>
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10 }}>
          {sites.map((site) => (
            <a
              key={site.id}
              href={goHref(linkBase, site, from)}
              {...target}
              style={{
                display: "flex",
                gap: 10,
                padding: 12,
                borderRadius: 10,
                background: palette.chip,
                border: `1px solid ${palette.border}`,
                borderLeft: `3px solid ${site.colors.accent}`,
                color: palette.fg,
                textDecoration: "none",
                minWidth: 0,
              }}
            >
              <span style={{ flexShrink: 0 }}>
                <SiteMark site={site} size={34} />
              </span>
              <span style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                <span style={{ fontSize: 13, fontWeight: 700 }}>
                  {site.name}
                  <span style={{ fontSize: 10, fontWeight: 600, color: palette.muted, marginLeft: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                    {site.audience}
                  </span>
                </span>
                <span style={{ fontSize: 11.5, color: palette.muted, lineHeight: 1.35 }}>{site.blurb}</span>
              </span>
            </a>
          ))}
        </div>
      </div>
    );
  }

  // strip
  return (
    <div
      style={{
        background: palette.bg,
        color: palette.fg,
        border: `1px solid ${palette.border}`,
        borderRadius: 12,
        padding: "12px 16px",
        fontFamily: FONT,
        display: "flex",
        alignItems: "center",
        gap: 16,
        boxSizing: "border-box",
        overflow: "hidden",
      }}
    >
      {heading && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 4,
            width: 128,
            flexShrink: 0,
            borderRight: `1px solid ${palette.border}`,
            paddingRight: 16,
          }}
        >
          <span style={{ fontSize: 10, letterSpacing: "0.14em", textTransform: "uppercase", color: palette.muted, fontWeight: 600 }}>
            More from the
          </span>
          <span style={{ fontSize: 14, fontWeight: 700, lineHeight: 1.15 }}>{NETWORK_NAME}</span>
        </div>
      )}
      {/* Chips wrap rather than scroll: a scrollbar-less overflow hides
          half the network on a desktop, and the embed resizes its iframe
          to fit, so an extra row costs nothing. */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 10,
          flex: "1 1 auto",
          minWidth: 0,
        }}
      >
        {sites.map((site) => (
          <a
            key={site.id}
            href={goHref(linkBase, site, from)}
            {...target}
            title={site.tagline}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 9,
              padding: "8px 10px",
              borderRadius: 10,
              background: palette.chip,
              border: `1px solid ${palette.border}`,
              color: palette.fg,
              textDecoration: "none",
              flex: "1 1 170px",
              minWidth: 0,
              maxWidth: 260,
              overflow: "hidden",
            }}
          >
            <span style={{ flexShrink: 0, display: "flex" }}>
              <SiteMark site={site} size={30} />
            </span>
            <span style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
              <span style={{ fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>{site.name}</span>
              <span style={{ fontSize: 10, color: palette.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {site.tagline}
              </span>
            </span>
          </a>
        ))}
      </div>
    </div>
  );
}
