"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { KeyRound, Plus, Copy, Loader2, Trash2, Users, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";
import type { DigitalFile } from "../../types";
import type { BackerReportSummary } from "./kickstarter-backers-card";

interface AccessCode {
  id: string;
  name: string;
  code: string;
  digitalFileIds: string[];
  files: { id: string; name: string }[];
  isActive: boolean;
  maxRedemptions: number | null;
  expiresAt: string | null;
  redemptionCount: number;
  requireBackerNumber: boolean;
  qualifyingItems: string[];
  fileRules?: { fileId: string; items: string[] }[];
  /** "KICKSTARTER_PULL_IN" for the code the pull-in keeps up to date. */
  kind?: string;
  createdAt: string;
}

// Access codes: a code the creator hands to people who backed somewhere
// else (Kickstarter) so they can unlock the campaign's digital files in
// their IndieCrowdfund library without a pledge here.
export function AccessCodesCard({
  projectId,
  digitalFiles,
  createForFileId,
  onCreateHandled,
  onCodesLoaded,
  backerReport,
  embedded = false,
  refreshKey = 0,
}: {
  projectId?: string;
  digitalFiles: DigitalFile[];
  /** From the Kickstarter Digital Backer Pull In card; enables "require backer number". */
  backerReport?: BackerReportSummary | null;
  /** Rendered inside the pull-in card: no card chrome of its own. */
  embedded?: boolean;
  /** Bump to reload the list (the pull-in creates and edits a code). */
  refreshKey?: number;
  /** Set by the Uploaded Files list: open the dialog with just this file ticked. */
  createForFileId?: string | null;
  onCreateHandled?: () => void;
  /** Lets the file list show which codes unlock each file. */
  onCodesLoaded?: (codes: { id: string; code: string; name: string; isActive: boolean; digitalFileIds: string[] }[]) => void;
}) {
  const [codes, setCodes] = useState<AccessCode[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("Kickstarter Discount Code");
  const [customCode, setCustomCode] = useState("");
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]);
  const [maxRedemptions, setMaxRedemptions] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [requireBackerNumber, setRequireBackerNumber] = useState(false);
  const [qualifyingItems, setQualifyingItems] = useState<string[]>([]);
  const [customItem, setCustomItem] = useState("");
  // One code, different files per backer: which pledge items earn each file.
  const [perFileRules, setPerFileRules] = useState(false);
  const [fileRules, setFileRules] = useState<Record<string, string[]>>({});
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const hasReport = !!backerReport && backerReport.total > 0;

  const readyFiles = digitalFiles.filter((f) => !f.uploadStatus || f.uploadStatus === "READY");

  const load = useCallback(async () => {
    if (!projectId) return;
    try {
      const res = await fetch(`/api/creator/indiekit/access-codes?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setCodes(data.codes || []);
      onCodesLoaded?.(data.codes || []);
    } catch {
      setCodes([]);
    }
  }, [projectId, onCodesLoaded]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const openCreate = useCallback((onlyFileId?: string | null) => {
    setName("Kickstarter Discount Code");
    setCustomCode("");
    setSelectedFiles(onlyFileId ? [onlyFileId] : readyFiles.map((f) => f.id));
    setMaxRedemptions("");
    setExpiresAt("");
    setRequireBackerNumber(hasReport);
    setQualifyingItems([]);
    setCustomItem("");
    setPerFileRules(false);
    setFileRules({});
    setShowCreate(true);
  // readyFiles is derived from the digitalFiles prop each render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [digitalFiles, hasReport]);

  // "Create code" pressed on one file's row.
  useEffect(() => {
    if (createForFileId) {
      openCreate(createForFileId);
      onCreateHandled?.();
    }
  }, [createForFileId, openCreate, onCreateHandled]);

  const create = async () => {
    if (!projectId) return;
    if (selectedFiles.length === 0) {
      toast.error("Pick at least one file the code unlocks");
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/access-codes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          name: name.trim(),
          code: customCode.trim() || undefined,
          digitalFileIds: selectedFiles,
          maxRedemptions: maxRedemptions ? Number(maxRedemptions) : null,
          expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59`).toISOString() : null,
          requireBackerNumber,
          qualifyingItems: requireBackerNumber && !perFileRules ? qualifyingItems : [],
          fileRules:
            requireBackerNumber && perFileRules
              ? selectedFiles.map((fileId) => ({ fileId, items: fileRules[fileId] ?? [] })).filter((r) => r.items.length > 0)
              : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not create the code");
      toast.success(`Code created: ${data.code.code}`);
      setShowCreate(false);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not create the code");
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (c: AccessCode) => {
    if (!projectId) return;
    setBusyId(c.id);
    try {
      const res = await apiFetch("/api/creator/indiekit/access-codes", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, codeId: c.id, isActive: !c.isActive }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not update the code");
      toast.success(c.isActive ? "Code turned off" : "Code turned on");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update the code");
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (c: AccessCode) => {
    if (!projectId) return;
    if (!confirm(`Delete "${c.name}" (${c.code})? Only possible while nobody has redeemed it.`)) return;
    setBusyId(c.id);
    try {
      const res = await apiFetch(`/api/creator/indiekit/access-codes?projectId=${encodeURIComponent(projectId)}&codeId=${encodeURIComponent(c.id)}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not delete the code");
      toast.success("Code deleted");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not delete the code");
    } finally {
      setBusyId(null);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Could not copy — select the code and copy it by hand");
    }
  };

  return (
    <Card className={embedded ? "border-0 shadow-none bg-transparent" : undefined}>
      <CardHeader className={`flex flex-row items-start justify-between gap-3${embedded ? " p-0 pb-3" : ""}`}>
        <div>
          <CardTitle className={`flex items-center gap-2${embedded ? " text-base" : ""}`}>
            <KeyRound className="h-5 w-5 text-teal-600" />
            Access Codes
          </CardTitle>
          <CardDescription>
            {embedded
              ? "Every code for this campaign, including the one the pull-in made. Create extra codes by hand for people who are not on the Kickstarter list: convention buyers, your own store, a one-off gift."
              : "Give a code to people who backed you elsewhere (Kickstarter, conventions, your store). They create a free IndieCrowdfund account, open their Digital Library, type the code, and your files appear."}
          </CardDescription>
        </div>
        <Button onClick={() => openCreate()} variant="outline" disabled={readyFiles.length === 0} title={readyFiles.length === 0 ? "Upload a file first" : undefined}>
          <Plus className="h-4 w-4 mr-2" />
          Create Code
        </Button>
      </CardHeader>
      <CardContent className={embedded ? "p-0" : undefined}>
        {codes === null ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading codes…
          </div>
        ) : codes.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No codes yet. Create one, then send it to your backers with the claim instructions.
          </p>
        ) : (
          <div className="space-y-3">
            {codes.map((c) => (
              <div key={c.id} className="rounded-lg border p-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="font-medium">{c.name}</p>
                    <Badge className={c.isActive ? "bg-emerald-100 text-emerald-700" : "bg-muted text-muted-foreground"}>
                      {c.isActive ? "Active" : "Off"}
                    </Badge>
                    {c.kind === "KICKSTARTER_PULL_IN" && (
                      <Badge variant="outline" className="border-emerald-400 text-emerald-700">Kickstarter pull-in · automatic</Badge>
                    )}
                    {c.expiresAt && new Date(c.expiresAt) < new Date() && (
                      <Badge variant="outline" className="border-amber-400 text-amber-700">Expired</Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="rounded bg-muted px-2 py-1 text-base font-mono tracking-wider">{c.code}</code>
                    <Button size="sm" variant="ghost" onClick={() => copy(c.code)} title="Copy code">
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Unlocks: {c.files.map((f) => f.name).join(", ")}
                  </p>
                  {c.requireBackerNumber && (
                    <p className="text-xs text-emerald-700 flex items-center gap-1">
                      <ShieldCheck className="h-3 w-3" />
                      Backer # required
                      {c.fileRules && c.fileRules.length > 0
                        ? " · each backer gets only the files they pledged for"
                        : c.qualifyingItems.length > 0
                          ? ` · only backers with: ${c.qualifyingItems.join(", ")}`
                          : " · any imported backer"}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground flex items-center gap-1">
                    <Users className="h-3 w-3" />
                    {c.redemptionCount} redeemed{c.maxRedemptions ? ` of ${c.maxRedemptions}` : ""}
                    {c.expiresAt ? ` · expires ${new Date(c.expiresAt).toLocaleDateString()}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <div className="flex items-center gap-2">
                    <Switch checked={c.isActive} disabled={busyId === c.id} onCheckedChange={() => toggleActive(c)} id={`code-${c.id}`} />
                    <Label htmlFor={`code-${c.id}`} className="text-xs text-muted-foreground">On</Label>
                  </div>
                  {c.redemptionCount === 0 && (
                    <Button size="sm" variant="ghost" className="text-red-600" disabled={busyId === c.id} onClick={() => remove(c)} title="Delete">
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Create an access code</DialogTitle>
            <DialogDescription>
              Anyone with the code can unlock the files you pick below in their IndieCrowdfund Digital Library.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="ac-name">Name (only you see this)</Label>
              <Input id="ac-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ac-code">Code (leave blank to generate one)</Label>
              <Input
                id="ac-code"
                value={customCode}
                onChange={(e) => setCustomCode(e.target.value.toUpperCase())}
                placeholder="e.g. PUPPET2-KS"
                maxLength={40}
                className="font-mono tracking-wider"
              />
              <p className="text-xs text-muted-foreground">Letters, numbers and hyphens. At least 6 characters. Not case-sensitive.</p>
            </div>
            <div className="space-y-2">
              <Label>Files this code unlocks</Label>
              <div className="space-y-2 rounded-md border p-3 max-h-48 overflow-y-auto">
                {readyFiles.map((f) => (
                  <label key={f.id} className="flex items-center gap-2 text-sm cursor-pointer">
                    <Checkbox
                      checked={selectedFiles.includes(f.id)}
                      onCheckedChange={(v) =>
                        setSelectedFiles((prev) => (v === true ? [...new Set([...prev, f.id])] : prev.filter((id) => id !== f.id)))
                      }
                    />
                    <span className="truncate">{f.name}</span>
                    <span className="text-xs text-muted-foreground ml-auto shrink-0">{f.size}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="rounded-md border p-3 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <Label htmlFor="ac-require" className="flex items-center gap-1.5">
                    <ShieldCheck className="h-4 w-4 text-emerald-600" />
                    Require a Kickstarter backer number
                  </Label>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {hasReport
                      ? `Checked against the ${backerReport!.total.toLocaleString()} backers you imported. Each number can be used by one account.`
                      : "Import your Kickstarter backer report first to turn this on."}
                  </p>
                </div>
                <Switch id="ac-require" checked={requireBackerNumber} disabled={!hasReport} onCheckedChange={setRequireBackerNumber} />
              </div>
              {requireBackerNumber && hasReport && selectedFiles.length > 1 && (
                <div className="flex items-center justify-between gap-3 border-t pt-3">
                  <div>
                    <Label htmlFor="ac-perfile">Give each backer only the files they pledged for</Label>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      One code for everyone. For each file, pick the Kickstarter items that earn it.
                    </p>
                  </div>
                  <Switch id="ac-perfile" checked={perFileRules} onCheckedChange={setPerFileRules} />
                </div>
              )}
              {requireBackerNumber && hasReport && perFileRules && selectedFiles.length > 1 && (
                <div className="space-y-2">
                  {readyFiles.filter((f) => selectedFiles.includes(f.id)).map((f) => {
                    const picked = fileRules[f.id] ?? [];
                    return (
                      <details key={f.id} className="rounded-md border p-2">
                        <summary className="cursor-pointer text-sm flex items-center gap-2">
                          <span className="truncate font-medium">{f.name}</span>
                          <span className="text-xs text-muted-foreground ml-auto shrink-0">
                            {picked.length === 0 ? "every backer" : `${picked.length} item${picked.length === 1 ? "" : "s"}`}
                          </span>
                        </summary>
                        <div className="mt-2 space-y-1.5 max-h-36 overflow-y-auto">
                          {backerReport!.items.map((it) => (
                            <label key={it.sku} className="flex items-center gap-2 text-sm cursor-pointer">
                              <Checkbox
                                checked={picked.includes(it.sku)}
                                onCheckedChange={(v) =>
                                  setFileRules((prev) => ({
                                    ...prev,
                                    [f.id]: v === true ? [...new Set([...(prev[f.id] ?? []), it.sku])] : (prev[f.id] ?? []).filter((x) => x !== it.sku),
                                  }))
                                }
                              />
                              <span className="truncate">{it.label}</span>
                              {it.label !== it.sku && <span className="font-mono text-xs text-muted-foreground">{it.sku}</span>}
                              <span className="text-xs text-muted-foreground ml-auto shrink-0">{it.backers}</span>
                            </label>
                          ))}
                        </div>
                      </details>
                    );
                  })}
                  <p className="text-xs text-muted-foreground">
                    A file left on &ldquo;every backer&rdquo; goes to anyone on your imported list.
                  </p>
                </div>
              )}
              {requireBackerNumber && hasReport && !perFileRules && (
                <div className="space-y-2">
                  <Label>Only backers whose pledge includes… (leave empty for any backer)</Label>
                  <div className="space-y-1.5 rounded-md border p-2 max-h-40 overflow-y-auto">
                    {backerReport!.items.map((it) => (
                      <label key={it.sku} className="flex items-center gap-2 text-sm cursor-pointer">
                        <Checkbox
                          checked={qualifyingItems.includes(it.sku)}
                          onCheckedChange={(v) =>
                            setQualifyingItems((prev) => (v === true ? [...new Set([...prev, it.sku])] : prev.filter((x) => x !== it.sku)))
                          }
                        />
                        <span className="truncate">{it.label}</span>
                        {it.label !== it.sku && <span className="font-mono text-xs text-muted-foreground">{it.sku}</span>}
                        <span className="text-xs text-muted-foreground ml-auto shrink-0">{it.backers}</span>
                      </label>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <Input
                      value={customItem}
                      onChange={(e) => setCustomItem(e.target.value)}
                      placeholder="Or type a SKU / reward title"
                      className="h-8 text-sm"
                      maxLength={120}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!customItem.trim()}
                      onClick={() => {
                        setQualifyingItems((prev) => [...new Set([...prev, customItem.trim()])]);
                        setCustomItem("");
                      }}
                    >
                      Add
                    </Button>
                  </div>
                  {qualifyingItems.length > 0 && (
                    <p className="text-xs text-muted-foreground">Qualifying: {qualifyingItems.join(", ")}</p>
                  )}
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ac-max">Max redemptions (optional)</Label>
                <Input id="ac-max" type="number" min={1} value={maxRedemptions} onChange={(e) => setMaxRedemptions(e.target.value)} placeholder="Unlimited" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ac-exp">Expires (optional)</Label>
                <Input id="ac-exp" type="date" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowCreate(false)} disabled={saving}>Cancel</Button>
            <Button onClick={create} disabled={saving || !name.trim() || selectedFiles.length === 0} className="bg-teal-600 hover:bg-teal-700">
              {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <KeyRound className="h-4 w-4 mr-2" />}
              Create code
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
