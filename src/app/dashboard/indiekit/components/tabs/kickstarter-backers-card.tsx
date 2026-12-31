"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  Search,
  Trash2,
  Upload,
  UserCheck,
} from "lucide-react";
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

interface PullInFile {
  id: string;
  name: string;
  displayName: string;
  size: string;
  isPdf: boolean;
  items: string[];
  suggested: string[];
}

interface PullInState {
  backers: { total: number; claimed: number };
  items: BackerReportItem[];
  files: PullInFile[];
  unmatchedFileIds: string[];
  code: { id: string; code: string; name: string; isActive: boolean; redemptionCount: number } | null;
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

/** What a rule entry is stored as for an imported item: its SKU, or its name when it has no real SKU. */
const ruleKey = (it: BackerReportItem) => (it.sku === "reward" || it.sku.startsWith("addon:") ? it.label : it.sku);

function StepHeader({ n, title, done, children }: { n: number; title: string; done: boolean; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <div
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${
          done ? "bg-emerald-600 text-white" : "bg-muted text-muted-foreground"
        }`}
      >
        {done ? <CheckCircle2 className="h-4 w-4" /> : n}
      </div>
      <div className="min-w-0 flex-1">
        <p className="font-semibold leading-7">{title}</p>
        {children}
      </div>
    </div>
  );
}

/**
 * Kickstarter Digital Backer Pull In.
 *
 * One place to bring a Kickstarter campaign's digital rewards onto
 * IndieCrowdfund. The creator imports Kickstarter's backer report; the
 * platform then matches each uploaded file to the pledge items that earn
 * it, creates a single access code, and offers a Word guide to send to
 * backers. A backer redeems with the code plus their Kickstarter backer
 * number and receives exactly what they pledged for. Manual access codes
 * (conventions, a creator's own store) live in the section at the bottom.
 */
export function KickstarterBackersCard({
  projectId,
  onSummaryChange,
  onCodeChange,
  children,
}: {
  projectId?: string;
  /** Lets the manual Access Codes section know which items exist to qualify on. */
  onSummaryChange?: (summary: BackerReportSummary) => void;
  /** Called after the pull-in created or edited its code, so code lists can reload. */
  onCodeChange?: () => void;
  /** The manual access-codes section, rendered at the bottom of the card. */
  children?: ReactNode;
}) {
  const [summary, setSummary] = useState<BackerReportSummary | null>(null);
  const [pullIn, setPullIn] = useState<PullInState | null>(null);
  const [importing, setImporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<BackerRow[] | null>(null);
  const [showItems, setShowItems] = useState(false);
  // Creator's unsaved edits to the matching: fileId → rule entries.
  const [draft, setDraft] = useState<Record<string, string[]> | null>(null);
  const [customCode, setCustomCode] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const apply = useCallback(
    (data: BackerReportSummary & { pullIn?: PullInState }) => {
      const s: BackerReportSummary = { total: data.total, claimed: data.claimed, lastImportedAt: data.lastImportedAt, items: data.items };
      setSummary(s);
      onSummaryChange?.(s);
      if (data.pullIn) setPullIn(data.pullIn);
      setDraft(null);
    },
    [onSummaryChange]
  );

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(`/api/creator/indiekit/kickstarter-backers?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      if (!res.ok) return;
      apply(await res.json());
    } catch {
      /* leave the card in its loading state; the next action retries */
    }
  }, [projectId, apply]);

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
      apply(data);
      onCodeChange?.();
      toast.success(
        `Imported ${data.created + data.updated} backers (${data.created} new, ${data.updated} updated${data.skipped ? `, ${data.skipped} rows skipped` : ""})${
          data.codeCreated ? ". Your access code was created." : ""
        }`
      );
      if (data.codeError) toast.error(data.codeError);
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
      apply(data);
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

  // Save the matching and/or a custom code text.
  const save = async (opts: { withCode?: boolean } = {}) => {
    if (!projectId || !pullIn) return;
    setSaving(true);
    try {
      const rules = draft
        ? pullIn.files.map((f) => ({ fileId: f.id, items: draft[f.id] ?? f.items })).filter((r) => r.items.length > 0)
        : undefined;
      const res = await apiFetch("/api/creator/indiekit/kickstarter-backers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, rules, customCode: opts.withCode ? customCode.trim() : undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not save");
      apply(data);
      onCodeChange?.();
      if (opts.withCode) setCustomCode("");
      toast.success(opts.withCode ? "Code updated" : "Matching saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not save");
    } finally {
      setSaving(false);
    }
  };

  const downloadGuide = async () => {
    if (!projectId) return;
    setDownloading(true);
    try {
      const params = new URLSearchParams({ projectId });
      if (contactEmail.trim()) params.set("contactEmail", contactEmail.trim());
      const res = await fetch(`/api/creator/indiekit/kickstarter-backers/guide?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Could not build the guide");
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || "how-to-claim-your-digital-rewards.docx";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("Instructions downloaded");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not build the guide");
    } finally {
      setDownloading(false);
    }
  };

  // Free a backer number that was redeemed by the wrong account.
  const release = async (bk: BackerRow) => {
    if (!projectId) return;
    const who = bk.claimedBy?.email || bk.claimedBy?.name || "that account";
    if (!confirm(`Release backer #${bk.backerNumber}? ${who} loses the files it unlocked with it, and the number can then be redeemed by the right account.`)) return;
    setReleasingId(bk.id);
    try {
      const res = await apiFetch("/api/creator/indiekit/kickstarter-backers", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, backerId: bk.id, action: "release" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not release");
      apply(data);
      setResults((prev) => prev?.map((r) => (r.id === bk.id ? { ...r, claimedBy: null, claimedAt: null } : r)) ?? null);
      toast.success(`Backer #${bk.backerNumber} released`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not release");
    } finally {
      setReleasingId(null);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Could not copy. Select the code and copy it by hand.");
    }
  };

  const imported = !!summary && summary.total > 0;
  const files = pullIn?.files ?? [];
  const itemsFor = (f: PullInFile) => draft?.[f.id] ?? f.items;
  const labelFor = (entry: string) => {
    const it = pullIn?.items.find((i) => ruleKey(i) === entry);
    return it && it.label !== entry ? `${it.label}` : entry;
  };
  const matchedCount = files.filter((f) => itemsFor(f).length > 0).length;
  const dirty = draft !== null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <FileSpreadsheet className="h-5 w-5 text-emerald-600" />
          Kickstarter Digital Backer Pull In
        </CardTitle>
        <CardDescription>
          Deliver your Kickstarter backers&apos; digital rewards here. Import the backer report and the rest is
          automatic: each file is matched to the pledges that earn it, one access code is created, and a Word guide
          is ready to send. A backer types the code and their Kickstarter backer number and receives exactly what they
          pledged for.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* ---------- Step 1: import ---------- */}
        <StepHeader n={1} title="Import your Kickstarter backer report" done={imported}>
          <div className="mt-2 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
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
              <Button onClick={() => fileInput.current?.click()} disabled={importing || !projectId} variant={imported ? "outline" : "default"} className={imported ? "" : "bg-emerald-600 hover:bg-emerald-700"}>
                {importing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Upload className="h-4 w-4 mr-2" />}
                {imported ? "Re-import CSV" : "Import CSV"}
              </Button>
              {summary === null ? (
                <span className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading…
                </span>
              ) : imported ? (
                <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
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
                </span>
              ) : null}
            </div>

            {summary !== null && !imported && (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                <p className="font-medium text-foreground mb-1">How to get the file</p>
                <p>
                  On Kickstarter open your project → <strong>Backer report</strong> → <strong>Export</strong> → download the CSV
                  (all backers, with add-ons). Upload it here. Backer numbers, emails, reward tiers and add-on quantities are
                  stored so each backer can be checked and given the right files.
                </p>
              </div>
            )}

            {imported && summary && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setShowItems((v) => !v)}>
                    {showItems ? "Hide Kickstarter items" : `Show Kickstarter items (${summary.items.length})`}
                  </Button>
                  <Button size="sm" variant="ghost" className="text-red-600" onClick={clear} disabled={clearing || summary.total === summary.claimed}>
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
                          <tr key={`${it.sku}:${it.label}`} className="border-t">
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
                  <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Look up a backer by number, email or name" aria-label="Search backers" />
                  <Button type="submit" variant="outline" disabled={searching || !query.trim()}>
                    {searching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                  </Button>
                </form>
                {results && (
                  <div className="space-y-2">
                    {results.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No backer matches that.</p>
                    ) : (
                      results.map((bk) => (
                        <div key={bk.id} className="rounded-md border p-3 text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono font-semibold">#{bk.backerNumber}</span>
                            <span className="font-medium">{bk.name || "(no name)"}</span>
                            <span className="text-muted-foreground">{bk.email}</span>
                            {bk.claimedBy ? (
                              <span className="ml-auto flex items-center gap-2">
                                <Badge className="bg-emerald-100 text-emerald-700">
                                  Redeemed by {bk.claimedBy.email || bk.claimedBy.name || "an account"}
                                </Badge>
                                <Button size="sm" variant="ghost" className="h-7 text-red-600" disabled={releasingId === bk.id} onClick={() => release(bk)}>
                                  {releasingId === bk.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Release"}
                                </Button>
                              </span>
                            ) : (
                              <Badge variant="outline" className="ml-auto">Not redeemed yet</Badge>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground mt-1">
                            {bk.rewardTitle || "No reward"}
                            {bk.pledgeAmount != null ? ` · $${bk.pledgeAmount.toFixed(2)}` : ""}
                            {bk.pledgedStatus ? ` · ${bk.pledgedStatus}` : ""}
                            {bk.backerUid ? ` · UID ${bk.backerUid}` : ""}
                          </p>
                          {bk.items.length > 0 && (
                            <p className="text-xs mt-1">Items: {bk.items.map((it) => `${it.label}${it.count > 1 ? ` ×${it.count}` : ""}`).join(", ")}</p>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </StepHeader>

        {/* ---------- Step 2: matching ---------- */}
        <StepHeader n={2} title="Files matched to what backers pledged for" done={imported && matchedCount > 0 && !dirty}>
          {!imported ? (
            <p className="text-sm text-muted-foreground">Done for you after the import. You can review and adjust it here.</p>
          ) : files.length === 0 ? (
            <p className="text-sm text-amber-700">Upload your digital files below first, then re-import (or reload) to match them.</p>
          ) : (
            <div className="mt-2 space-y-2">
              <p className="text-sm text-muted-foreground">
                Matched automatically from your Kickstarter items and your reward names. A backer receives a file when
                their pledge includes any item ticked for it. Tick more items to widen it (for example, tick the Deluxe
                item under the standard file if Deluxe backers should get both).
              </p>
              {files.map((f) => {
                const picked = itemsFor(f);
                return (
                  <details key={f.id} className="rounded-md border p-3">
                    <summary className="cursor-pointer text-sm flex flex-wrap items-center gap-2">
                      <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                      <span className="font-medium">{f.displayName}</span>
                      <span className="text-xs text-muted-foreground">{f.size}</span>
                      {picked.length === 0 ? (
                        <Badge variant="outline" className="border-amber-400 text-amber-700 ml-auto">
                          <AlertTriangle className="h-3 w-3 mr-1" />
                          Not matched · nobody receives this
                        </Badge>
                      ) : (
                        <span className="ml-auto flex flex-wrap gap-1 justify-end">
                          {picked.slice(0, 3).map((e) => (
                            <Badge key={e} variant="secondary" className="font-normal">{labelFor(e)}</Badge>
                          ))}
                          {picked.length > 3 && <Badge variant="secondary" className="font-normal">+{picked.length - 3}</Badge>}
                        </span>
                      )}
                    </summary>
                    <div className="mt-3 space-y-1.5 max-h-48 overflow-y-auto">
                      {(pullIn?.items ?? []).map((it) => {
                        const key = ruleKey(it);
                        return (
                          <label key={`${it.sku}:${it.label}`} className="flex items-center gap-2 text-sm cursor-pointer">
                            <Checkbox
                              checked={picked.includes(key)}
                              onCheckedChange={(v) =>
                                setDraft((prev) => {
                                  const base = prev ?? Object.fromEntries(files.map((x) => [x.id, x.items]));
                                  const cur = base[f.id] ?? [];
                                  return { ...base, [f.id]: v === true ? [...new Set([...cur, key])] : cur.filter((x) => x !== key) };
                                })
                              }
                            />
                            <span className="truncate">{it.label}</span>
                            {it.label !== it.sku && it.sku !== "reward" && !it.sku.startsWith("addon:") && (
                              <span className="font-mono text-xs text-muted-foreground">{it.sku}</span>
                            )}
                            <span className="text-xs text-muted-foreground ml-auto shrink-0">{it.backers} backers</span>
                          </label>
                        );
                      })}
                    </div>
                  </details>
                );
              })}
              {dirty && (
                <div className="flex items-center gap-2">
                  <Button onClick={() => save()} disabled={saving} className="bg-emerald-600 hover:bg-emerald-700">
                    {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
                    Save matching
                  </Button>
                  <Button variant="ghost" onClick={() => setDraft(null)} disabled={saving}>Discard changes</Button>
                </div>
              )}
            </div>
          )}
        </StepHeader>

        {/* ---------- Step 3: the code ---------- */}
        <StepHeader n={3} title="Your access code" done={!!pullIn?.code}>
          {!pullIn?.code ? (
            <p className="text-sm text-muted-foreground">Created for you after the import. Every backer uses the same code plus their own backer number.</p>
          ) : (
            <div className="mt-2 space-y-3">
              <div className="flex flex-wrap items-center gap-3">
                <code className="rounded bg-muted px-3 py-1.5 text-lg font-mono tracking-wider">{pullIn.code.code}</code>
                <Button size="sm" variant="outline" onClick={() => copy(pullIn.code!.code)}>
                  <Copy className="h-3.5 w-3.5 mr-1.5" />
                  Copy
                </Button>
                <span className="text-sm text-muted-foreground">
                  {pullIn.code.redemptionCount} redeemed · unlocks {matchedCount} of {files.length} files
                </span>
                {!pullIn.code.isActive && <Badge variant="outline" className="border-amber-400 text-amber-700">Turned off</Badge>}
              </div>
              <p className="text-sm text-muted-foreground">
                Every backer uses this one code together with their Kickstarter backer number. The number decides which
                files they receive, and each number works on one account.
              </p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1">
                  <Label htmlFor="pullin-code" className="text-xs">Prefer your own wording? (optional)</Label>
                  <Input
                    id="pullin-code"
                    value={customCode}
                    onChange={(e) => setCustomCode(e.target.value.toUpperCase())}
                    placeholder="e.g. MYBOOK-KICKSTARTER"
                    maxLength={40}
                    className="font-mono tracking-wider w-64"
                  />
                </div>
                <Button variant="outline" disabled={saving || customCode.trim().length < 6} onClick={() => save({ withCode: true })}>
                  Change code
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">Change it before you send the instructions. Anyone holding the old code would need the new one.</p>
            </div>
          )}
        </StepHeader>

        {/* ---------- Step 4: the guide ---------- */}
        <StepHeader n={4} title="Send your backers the instructions" done={false}>
          {!pullIn?.code ? (
            <p className="text-sm text-muted-foreground">A Word document with your code and step-by-step screenshots, ready once the import is done.</p>
          ) : (
            <div className="mt-2 space-y-3">
              <p className="text-sm text-muted-foreground">
                A Word document with your code, where to find a backer number, and illustrated steps from creating an
                account to downloading the files. Email it to your backers, post it as a Kickstarter update, or add it as
                a digital download in your own store.
              </p>
              <div className="flex flex-wrap items-end gap-2">
                <div className="space-y-1">
                  <Label htmlFor="pullin-contact" className="text-xs">Contact email printed in the guide (optional)</Label>
                  <Input
                    id="pullin-contact"
                    type="email"
                    value={contactEmail}
                    onChange={(e) => setContactEmail(e.target.value)}
                    placeholder="Leave blank to use your campaign contact email"
                    className="w-80 max-w-full"
                  />
                </div>
                <Button onClick={downloadGuide} disabled={downloading || matchedCount === 0 || dirty} className="bg-emerald-600 hover:bg-emerald-700">
                  {downloading ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
                  Download instructions (.docx)
                </Button>
              </div>
              {dirty && <p className="text-xs text-amber-700">Save your matching changes first so the guide lists the right files.</p>}
            </div>
          )}
        </StepHeader>

        {/* ---------- Manual codes ---------- */}
        {children && (
          <details className="rounded-md border p-3">
            <summary className="cursor-pointer text-sm font-medium">
              Other access codes (conventions, your own store, one-off codes)
            </summary>
            <div className="mt-3">{children}</div>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
