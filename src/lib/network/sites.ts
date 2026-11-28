/**
 * The Divinity Comics network: every site we run, as the ad banner shows
 * them. ONE place to edit. The banner at /embed/network, the loader script
 * at /embed/network.js, the JSON at /api/network/sites, the click redirect
 * at /go/[site] and the strip in our own footer all read from here.
 *
 * Colours and taglines were taken from each site's repo (globals.css /
 * tokens.json / metadata) or, for Divinity Comics, its live Shopify theme
 * settings. Entries marked `assumed` had no reachable source for that
 * field; fix them here and every surface updates.
 *
 * Pure module: no imports, safe in client bundles and the edge runtime.
 */

export type NetworkSiteId =
  | "indiecrowdfund"
  | "lettermycomic"
  | "printingcomics"
  | "impositionpdf"
  | "divinitycomics"
  | "nsfwcomix"
  | "divinitypayments"
  | "playtime"
  | "forevercomiccon"
  | "comicbistro";

export interface NetworkSite {
  id: NetworkSiteId;
  /** Name exactly as the product spells it. */
  name: string;
  url: string;
  /** Short line under the name. Under ~45 characters. */
  tagline: string;
  /** One sentence for the spotlight / grid layouts. */
  blurb: string;
  /** Who it's for, as a chip: "Creators", "Readers", "Shops". */
  audience: string;
  /** Brand colours as 6-digit hex with #. */
  colors: {
    /** The site's own page background. */
    bg: string;
    /** Text on that background. */
    fg: string;
    /** The one accent: buttons, marks. */
    accent: string;
  };
  /** Letters drawn on the mark when there is no vector logo. */
  monogram: string;
  /**
   * 18+ sites. Left out unless the host asks for them with ?adult=1, so
   * a print shop or a convention page never shows them by accident.
   */
  adult?: boolean;
  /** Fields that could not be verified from a repo or live site. */
  assumed?: Array<"url" | "tagline" | "colors" | "name">;
}

export const NETWORK_NAME = "Divinity Comics network";

export const NETWORK_SITES: readonly NetworkSite[] = [
  {
    id: "indiecrowdfund",
    name: "IndieCrowdfund",
    url: "https://indiecrowdfund.com",
    tagline: "Crowdfunding built for indie creators",
    blurb: "Launch a campaign, keep more of what you raise, and ship with a pledge manager built for comics.",
    audience: "Creators",
    colors: { bg: "#0c0e12", fg: "#fafafa", accent: "#1abc71" },
    monogram: "IC",
  },
  {
    id: "divinitycomics",
    name: "Divinity Comics",
    url: "https://divinitycomics.com",
    tagline: "More variant covers than shelf space",
    blurb: "Independent comics, prints, digitals and collectibles, straight from the studio.",
    audience: "Readers",
    colors: { bg: "#10140d", fg: "#ece6d9", accent: "#e3a93c" },
    monogram: "D",
  },
  {
    id: "nsfwcomix",
    name: "NSFWComix",
    url: "https://nsfwcomix.com",
    tagline: "Your comic. Your rules.",
    blurb: "Creator-owned comics, adult work welcome. Publish free, keep your rights, read frame by frame on any screen.",
    audience: "Readers · 18+",
    colors: { bg: "#100f0d", fg: "#f4eee1", accent: "#ff2e88" },
    monogram: "nsfw",
    adult: true,
  },
  {
    id: "lettermycomic",
    name: "LetterMyComic",
    url: "https://lettermycomic.com",
    tagline: "Comic lettering, right in your browser",
    blurb: "Balloons, SFX, 150+ comic fonts and print-ready export. Letter your comic like a pro without installing anything.",
    audience: "Creators",
    colors: { bg: "#24303f", fg: "#ffffff", accent: "#f0812c" },
    monogram: "ABC",
  },
  {
    id: "printingcomics",
    name: "Printing Comics",
    url: "https://printingcomics.com",
    tagline: "Custom comic & graphic novel printing",
    blurb: "Short-run and bulk printing for independent creators, publishers and studios. Printed and shipped from the US.",
    audience: "Creators",
    colors: { bg: "#ffffff", fg: "#1a1a1a", accent: "#c61a22" },
    monogram: "PC",
  },
  {
    id: "impositionpdf",
    name: "ImpositionPDF",
    url: "https://impositionpdf.com",
    tagline: "Print-ready PDF imposition in your browser",
    blurb: "Booklets, N-up, step and repeat and variable data, built in your browser. Your files never get uploaded.",
    audience: "Print shops",
    colors: { bg: "#0a0a0d", fg: "#f4f4f7", accent: "#7c5cff" },
    monogram: "IP",
    assumed: ["url"],
  },
  {
    id: "comicbistro",
    name: "Comic Bistro",
    url: "https://comicbistro.com",
    tagline: "Independent comics, served to every shop",
    blurb: "A wholesale distributor for indie comics: publishers list, shops order from a monthly catalog, we print to the count and ship.",
    audience: "Shops",
    colors: { bg: "#fffbf3", fg: "#1a1208", accent: "#c8871a" },
    monogram: "CB",
  },
  {
    id: "divinitypayments",
    name: "Divinity Payments",
    url: "https://divinitycoin.com",
    tagline: "Payments built for creators",
    blurb: "Hosted checkout, saved cards and payouts for creator platforms, with dispute evidence built in.",
    audience: "Platforms",
    colors: { bg: "#0b1f3a", fg: "#f3f6fb", accent: "#10b981" },
    monogram: "DP",
    assumed: ["tagline", "colors"],
  },
  {
    id: "playtime",
    name: "PlayTime",
    url: "https://playtimetcg.com",
    tagline: "Roll the die. Raise the heat.",
    blurb: "A card game for couples written by a practicing sex therapist. 72 cards, one 12-sided die.",
    audience: "Couples · 18+",
    colors: { bg: "#0d0b10", fg: "#f2f0f4", accent: "#ff5c8a" },
    monogram: "PT",
    adult: true,
  },
  {
    id: "forevercomiccon",
    name: "ForeverComicCon",
    url: "https://forevercomiccon.com",
    tagline: "The comic convention that never closes",
    blurb: "A 3D virtual comic con open 24/7 in your browser. Publishers, artists and shops own booths on a real show floor. Walking it is free.",
    audience: "Fans & exhibitors",
    colors: { bg: "#0b1020", fg: "#eef2ff", accent: "#ffcf5c" },
    monogram: "F",
    assumed: ["url"],
  },
];

const BY_ID = new Map(NETWORK_SITES.map((s) => [s.id, s]));

export function getNetworkSite(id: string): NetworkSite | undefined {
  return BY_ID.get(id as NetworkSiteId);
}

export function isNetworkSiteId(id: string): id is NetworkSiteId {
  return BY_ID.has(id as NetworkSiteId);
}

/**
 * Which site is hosting the banner, from a hostname. Used to leave the
 * host's own entry out ("exclude" defaults to this), so a banner on
 * printingcomics.com never advertises Printing Comics to itself.
 */
export function networkSiteForHost(hostname: string | null | undefined): NetworkSite | undefined {
  if (!hostname) return undefined;
  const h = hostname.toLowerCase().replace(/^www\./, "");
  return NETWORK_SITES.find((s) => {
    try {
      const u = new URL(s.url).hostname.replace(/^www\./, "");
      return h === u || h.endsWith(`.${u}`);
    } catch {
      return false;
    }
  });
}

export interface NetworkSelection {
  /** Site ids to leave out (the host site, usually). */
  exclude?: string[];
  /** Include 18+ sites. Default false. */
  adult?: boolean;
  /** Keep only these ids, in this order, when given. */
  only?: string[];
}

export function selectNetworkSites(sel: NetworkSelection = {}): NetworkSite[] {
  const exclude = new Set((sel.exclude ?? []).map((s) => s.toLowerCase()));
  let list = NETWORK_SITES.filter((s) => !exclude.has(s.id));
  if (!sel.adult) list = list.filter((s) => !s.adult);
  if (sel.only && sel.only.length > 0) {
    const want = sel.only.map((s) => s.toLowerCase());
    list = want.map((id) => list.find((s) => s.id === id)).filter((s): s is NetworkSite => !!s);
  }
  return list;
}

/** Outbound link with attribution, so each site can see what the banner sends. */
export function networkOutboundUrl(site: NetworkSite, from: string | null | undefined): string {
  const u = new URL(site.url);
  u.searchParams.set("utm_source", (from || "network").replace(/[^a-z0-9._-]/gi, "").slice(0, 60) || "network");
  u.searchParams.set("utm_medium", "network-banner");
  u.searchParams.set("utm_campaign", "divinity-network");
  return u.toString();
}

/** Relative luminance, for picking readable text on a brand colour. */
export function isDarkColor(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) < 0.4;
}
