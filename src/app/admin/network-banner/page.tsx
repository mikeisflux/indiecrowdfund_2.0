"use client";

import { useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Copy, Check, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { NETWORK_SITES, type NetworkSiteId } from "@/lib/network/sites";

/**
 * Admin → Network Banner: pick the site you are pasting into, the layout and
 * theme, copy the tag. The preview below is the real embed, so what you see
 * is what that site gets. Site data itself lives in src/lib/network/sites.ts.
 */
type Layout = "strip" | "grid" | "spotlight";

export default function NetworkBannerAdminPage() {
  const [host, setHost] = useState<NetworkSiteId | "other">("divinitycomics");
  const [layout, setLayout] = useState<Layout>("strip");
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [hideAdult, setHideAdult] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://indiecrowdfund.com";

  const attrs = useMemo(() => {
    const a: string[] = [`data-layout="${layout}"`, `data-theme="${theme}"`];
    if (host !== "other") a.push(`data-exclude="${host}"`, `data-from="${host}"`);
    if (hideAdult) a.push(`data-adult="0"`);
    return a.join(" ");
  }, [host, layout, theme, hideAdult]);

  const query = useMemo(() => {
    const p = new URLSearchParams({ layout, theme });
    if (host !== "other") {
      p.set("exclude", host);
      p.set("from", host);
    }
    if (hideAdult) p.set("adult", "0");
    return p.toString();
  }, [host, layout, theme, hideAdult]);

  const scriptTag = `<script src="${origin}/embed/network.js" async ${attrs}></script>`;
  const iframeTag = `<iframe src="${origin}/embed/network?${query}" title="More from the Divinity Comics network" loading="lazy" scrolling="no" style="width:100%;border:0;height:${layout === "grid" ? 460 : 92}px"></iframe>`;
  const jsonUrl = `${origin}/api/network/sites?${host !== "other" ? `exclude=${host}&from=${host}` : ""}${hideAdult ? "&adult=0" : ""}`;

  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      toast.success(`${label} copied`);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      toast.error("Could not copy. Select the text and copy it by hand.");
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Network Banner</h1>
        <p className="text-muted-foreground">
          One tag that advertises every site in the network on every other site. The host&apos;s own entry is left out;
          every other site shows, 18+ ones included. Clicks come back through <code>/go/&lt;site&gt;</code> with UTM
          attribution.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[320px_1fr]">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Options</CardTitle>
            <CardDescription>Pick where the tag will live.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="space-y-2">
              <Label>Pasting into</Label>
              <select
                className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                value={host}
                onChange={(e) => setHost(e.target.value as NetworkSiteId | "other")}
              >
                {NETWORK_SITES.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
                <option value="other">Somewhere else (show every site)</option>
              </select>
            </div>
            <div className="space-y-2">
              <Label>Layout</Label>
              <div className="flex gap-2">
                {(["strip", "grid", "spotlight"] as Layout[]).map((l) => (
                  <Button key={l} type="button" size="sm" variant={layout === l ? "default" : "outline"} onClick={() => setLayout(l)}>
                    {l}
                  </Button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                Strip for a footer bar, grid for a sidebar or a “more from us” section, spotlight for a 728×90 slot that
                rotates one site at a time.
              </p>
            </div>
            <div className="space-y-2">
              <Label>Theme</Label>
              <div className="flex gap-2">
                {(["dark", "light"] as const).map((t) => (
                  <Button key={t} type="button" size="sm" variant={theme === t ? "default" : "outline"} onClick={() => setTheme(t)}>
                    {t}
                  </Button>
                ))}
              </div>
            </div>
            <div className="flex items-center justify-between">
              <div>
                <Label htmlFor="hide-adult">Hide 18+ sites</Label>
                <p className="text-xs text-muted-foreground">NSFWComix and PlayTime show by default</p>
              </div>
              <Switch id="hide-adult" checked={hideAdult} onCheckedChange={setHideAdult} />
            </div>

            <div className="border-t pt-4 space-y-2">
              <Label>Sites in the registry</Label>
              <ul className="space-y-1 text-xs">
                {NETWORK_SITES.map((s) => (
                  <li key={s.id} className="flex items-center gap-2">
                    <span className="inline-block h-3 w-3 rounded-sm" style={{ background: s.colors.accent }} />
                    <span className="font-medium">{s.name}</span>
                    {s.adult && <Badge variant="outline" className="text-[10px] px-1 py-0">18+</Badge>}
                    {s.assumed && s.assumed.length > 0 && (
                      <Badge variant="secondary" className="text-[10px] px-1 py-0" title={`Not verified: ${s.assumed.join(", ")}`}>
                        check {s.assumed.join(", ")}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">
                Edit names, taglines, colours and URLs in <code>src/lib/network/sites.ts</code>; every surface updates on
                the next deploy.
              </p>
            </div>
          </CardContent>
        </Card>

        <div className="space-y-6">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Preview</CardTitle>
              <CardDescription>This is the live embed, exactly as the other site will see it.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="rounded-lg border bg-muted/30 p-4">
                <iframe
                  key={query}
                  src={`/embed/network?${query}`}
                  title="Network banner preview"
                  scrolling="no"
                  style={{ width: "100%", border: 0, height: layout === "grid" ? 460 : 92 }}
                />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Script tag (recommended)</CardTitle>
              <CardDescription>Sizes itself and leaves the host site out automatically.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{scriptTag}</pre>
              <Button type="button" size="sm" variant="outline" onClick={() => copy("Script tag", scriptTag)}>
                {copied === "Script tag" ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />}
                Copy
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Plain iframe</CardTitle>
              <CardDescription>For places that strip scripts (some page builders, Shopify sections).</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{iframeTag}</pre>
              <Button type="button" size="sm" variant="outline" onClick={() => copy("Iframe tag", iframeTag)}>
                {copied === "Iframe tag" ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />}
                Copy
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">JSON</CardTitle>
              <CardDescription>For a site that wants to draw the banner in its own markup.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">{jsonUrl}</pre>
              <div className="flex gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => copy("JSON URL", jsonUrl)}>
                  {copied === "JSON URL" ? <Check className="h-4 w-4 mr-1" /> : <Copy className="h-4 w-4 mr-1" />}
                  Copy
                </Button>
                <Button type="button" size="sm" variant="ghost" asChild>
                  <a href={jsonUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="h-4 w-4 mr-1" /> Open
                  </a>
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
