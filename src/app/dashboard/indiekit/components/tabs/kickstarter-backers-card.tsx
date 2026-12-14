"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { FileSpreadsheet, Loader2, Search, Trash2, Upload, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";

export interface BackerReportItem {
  sku: string;
  label: string;
  backers: number;
}

export interface BackerReportSummary {
  total: number;
  claimed: number;
  lastImportedAt: string | null;
  items: BackerReportItem[];
}

interface BackerRow {
  id: string;
  backerNumber: string;
  backerUid: string | null;
  name: string | null;
  email: string | null;
  rewardTitle: string | null;
  pledgeAmount: number | null;
  pledgedStatus: string | null;
  items: { sku: string; label: string; count: number }[];
  claimedBy: { id: string; email: string | null; name: string | null } | null;
  claimedAt: string | null;
}

/**
 * Kickstarter backer report: import the CSV Kickstarter exports so access
 * codes can demand a backer number and only unlock what each backer paid
 * for. Re-importing refreshes pledge details without touching claims.
 */
export function KickstarterBackersCard({
  projectId,
  onSummaryChange,
}: {
  projectId?: string;
  /** Lets the Access Codes card know which items exist to qualify on. */
  onSummaryChange?: (summary: BackerReportSummary) => void;
}) {
  const [summary, setSummary] = useState<BackerReportSummary | null>(null);
  const [importing, setImporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<BackerRow[] | null>(null);
  const [showItems, setShowItems] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const applySummary = useCallback(
    (s: BackerReportSummary) => {
      setSummary(s);
      onSummaryChange?.(s);
    },
    [onSummaryChange]
  );

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(`/api/creator/indiekit/kickstarter-backers?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      if (!res.ok) return;
      applySummary(await res.json());
    } catch {
      /* leave the card in its loading state; the next action retries */
    }
  }, [projectId, applySummary]);

  useEffect(() => {
    load();
  }, [load]);

  const importFile = async (file: File) => {
    if (!projectId) return;
    setImporting(true);
    try {
      const form = new FormData();
      form.append("projectId", projectId);
      form.append("file", file);
      const res = await apiFetch("/api/creator/indiekit/kickstarter-backers", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Import failed");
      applySummary(data);
      toast.success(
        `Imported ${data.created + data.updated} backers (${data.created} new, ${data.updated} updated${data.skipped ? `, ${data.skipped} rows skipped` : ""})`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Import failed");
    } finally {
      setImporting(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  };

  const clear = async () => {
    if (!projectId || !summary) return;
    if (!confirm(`Remove the ${summary.total - summary.claimed} unclaimed backers from the list? Backers who already redeemed are kept.`)) return;
    setClearing(true);
    try {
      const res = await apiFetch(`/api/creator/indiekit/kickstarter-backers?projectId=${encodeURIComponent(projectId)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not clear the list");
      applySummary(data);
      setResults(null);
      toast.success(`Removed ${data.removed} backers`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not clear the list");
    } finally {
      setClearing(false);
    }
  };

  const search = async () => {
    if (!projectId || !query.trim()) {
      setResults(null);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch(
        `/api/creator/indiekit/kickstarter-backers?projectId=${encodeURIComponent(projectId)}&q=${encodeURIComponent(query.trim())}`,
        { cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Search failed");
      setResults(data.backers || []);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Search failed");
    } finally {
      setSearching(false);
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div>
          <CardTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-emerald-600" />
            Kickstarter Backer Report
          </CardTitle>
          <CardDescription>
            Import the backer report CSV from Kickstarter. Access codes can then require each backer&apos;s number and
            only unlock the digital items they pledged for. Re-import any time to refresh; claims are kept.
          </CardDescription>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <input
            ref={fileInput}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) importFile(f);
            }}
          />
          <Button onClick={() => fileInput.current?.click()} disabled={importing || !projectId} variant="outline">
            {importing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
            {summary && summary.total > 0 ? "Re-import CSV" : "Import CSV"}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {summary === null ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading…
          </div>
        ) : summary.total === 0 ? (
          <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground mb-1">How to get the file</p>
            <p>
              On Kickstarter open your project → <strong>Backer report</strong> → <strong>Export</strong> → download the CSV
              (all backers, with add-ons). Upload it here. Backer numbers, emails, reward tiers and add-on quantities are
              stored so codes can be checked against them.
            </p>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <span>
                <strong>{summary.total.toLocaleString()}</strong> backers imported
              </span>
              <span className="flex items-center gap-1">
                <UserCheck className="h-4 w-4 text-emerald-600" />
                <strong>{summary.claimed.toLocaleString()}</strong> have redeemed
              </span>
              {summary.lastImportedAt && (
                <span className="text-muted-foreground">Last import {new Date(summary.lastImportedAt).toLocaleString()}</span>
              )}
              <Button size="sm" variant="ghost" onClick={() => setShowItems((v) => !v)}>
                {showItems ? "Hide items" : `Show items (${summary.items.length})`}
              </Button>
              <Button size="sm" variant="ghost" className="text-red-600 ml-auto" onClick={clear} disabled={clearing || summary.total === summary.claimed}>
                {clearing ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Trash2 className="h-4 w-4 mr-1" />}
                Clear unclaimed
              </Button>
            </div>

            {showItems && (
              <div className="rounded-md border max-h-64 overflow-y-auto">
                <table className="w-full text-sm">
                  <thead className="bg-muted/50 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-medium">Item</th>
                      <th className="text-left px-3 py-2 font-medium">SKU</th>
                      <th className="text-right px-3 py-2 font-medium">Backers</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.items.map((it) => (
                      <tr key={it.sku} className="border-t">
                        <td className="px-3 py-1.5">{it.label}</td>
                        <td className="px-3 py-1.5 font-mono text-xs text-muted-foreground">{it.sku}</td>
                        <td className="px-3 py-1.5 text-right">{it.backers.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                search();
              }}
            >
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Look up a backer by number, email or name"
                aria-label="Search backers"
              />
              <Button type="submit" variant="outline" disabled={searching || !query.trim()}>
                {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              </Button>
            </form>

            {results && (
              <div className="space-y-2">
                {results.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No backer matches that.</p>
                ) : (
                  results.map((b) => (
                    <div key={b.id} className="rounded-md border p-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono font-semibold">#{b.backerNumber}</span>
                        <span className="font-medium">{b.name || "(no name)"}</span>
                        <span className="text-muted-foreground">{b.email}</span>
                        {b.claimedBy ? (
                          <Badge className="bg-emerald-100 text-emerald-700 ml-auto">
                            Redeemed by {b.claimedBy.email || b.claimedBy.name || "an account"}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="ml-auto">Not redeemed yet</Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        {b.rewardTitle || "No reward"}
                        {b.pledgeAmount != null ? ` · $${b.pledgeAmount.toFixed(2)}` : ""}
                        {b.pledgedStatus ? ` · ${b.pledgedStatus}` : ""}
                        {b.backerUid ? ` · UID ${b.backerUid}` : ""}
                      </p>
                      {b.items.length > 0 && (
                        <p className="text-xs mt-1">
                          Items:{" "}
                          {b.items.map((it) => `${it.label}${it.count > 1 ? ` ×${it.count}` : ""}`).join(", ")}
                        </p>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
