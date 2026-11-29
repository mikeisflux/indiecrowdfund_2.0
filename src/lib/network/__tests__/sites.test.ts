import { describe, expect, it } from "vitest";
import {
  NETWORK_SITES,
  getNetworkSite,
  isDarkColor,
  networkOutboundUrl,
  networkSiteForHost,
  selectNetworkSites,
} from "../sites";

describe("network site registry", () => {
  it("lists all ten sites with unique ids and valid colours", () => {
    expect(NETWORK_SITES).toHaveLength(10);
    const ids = new Set(NETWORK_SITES.map((s) => s.id));
    expect(ids.size).toBe(10);
    for (const s of NETWORK_SITES) {
      expect(s.url).toMatch(/^https:\/\//);
      for (const c of Object.values(s.colors)) expect(c).toMatch(/^#[0-9a-f]{6}$/i);
      expect(s.tagline.length).toBeLessThanOrEqual(48);
    }
  });

  it("shows 18+ sites by default and hides them only on request", () => {
    const def = selectNetworkSites();
    expect(def.some((s) => s.id === "nsfwcomix")).toBe(true);
    expect(def.some((s) => s.id === "playtime")).toBe(true);
    expect(selectNetworkSites({ hideAdult: true }).some((s) => s.adult)).toBe(false);
  });

  it("excludes the host and honours only-ordering", () => {
    expect(selectNetworkSites({ exclude: ["indiecrowdfund"] }).some((s) => s.id === "indiecrowdfund")).toBe(false);
    const only = selectNetworkSites({ only: ["comicbistro", "lettermycomic"] });
    expect(only.map((s) => s.id)).toEqual(["comicbistro", "lettermycomic"]);
  });

  it("recognises a host site from its hostname", () => {
    expect(networkSiteForHost("www.printingcomics.com")?.id).toBe("printingcomics");
    expect(networkSiteForHost("shop.divinitycomics.com")?.id).toBe("divinitycomics");
    expect(networkSiteForHost("example.com")).toBeUndefined();
    expect(networkSiteForHost(null)).toBeUndefined();
  });

  it("builds outbound links with sanitised UTM attribution", () => {
    const u = new URL(networkOutboundUrl(getNetworkSite("comicbistro")!, "printing comics <x>"));
    expect(u.hostname).toBe("comicbistro.com");
    expect(u.searchParams.get("utm_source")).toBe("printingcomicsx");
    expect(u.searchParams.get("utm_medium")).toBe("network-banner");
    expect(new URL(networkOutboundUrl(getNetworkSite("lettermycomic")!, null)).searchParams.get("utm_source")).toBe("network");
  });

  it("judges colour darkness", () => {
    expect(isDarkColor("#0c0e12")).toBe(true);
    expect(isDarkColor("#ffffff")).toBe(false);
  });
});
