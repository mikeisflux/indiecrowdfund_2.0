"use client";

import { apiFetch } from "@/lib/fetch-utils";
import { useCallback, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Plus,
  Eye,
  Mail,
  FileText,
  Download,
  Send,
  Trash2,
  HelpCircle,
  Loader2,
  AlertTriangle,
  RefreshCw,
  KeyRound,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { uploadDigitalFileChunked, ChunkedUploadError } from "@/lib/digital-upload-client";
import type { DigitalFile, DistributionRule, FulfillmentStats } from "../../types";
import { AccessCodesCard } from "./access-codes-card";
import { KickstarterBackersCard, type BackerReportSummary } from "./kickstarter-backers-card";

interface DigitalTabProps {
  stats: FulfillmentStats | null;
  digitalFiles: DigitalFile[];
  distributionRules: DistributionRule[];
  onOpenUploadDialog: () => void;
  onOpenDistributionDialog: () => void;
  projectId?: string;
  onRefresh?: () => void;
}

export function DigitalTab({
  stats,
  digitalFiles,
  distributionRules,
  onOpenUploadDialog,
  onOpenDistributionDialog,
  projectId,
  onRefresh,
}: DigitalTabProps) {
  const [isBlastingEmails, setIsBlastingEmails] = useState(false);
  const [isStartingDistributions, setIsStartingDistributions] = useState(false);
  const [refreshingRuleId, setRefreshingRuleId] = useState<string | null>(null);
  const [deletingRuleId, setDeletingRuleId] = useState<string | null>(null);
  const [distributingFileId, setDistributingFileId] = useState<string | null>(null);
  const [deletingFileId, setDeletingFileId] = useState<string | null>(null);
  const [confirmDeleteRule, setConfirmDeleteRule] = useState<DistributionRule | null>(null);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState<DigitalFile | null>(null);
  const [showViewDownloads, setShowViewDownloads] = useState(false);
  // Replace file state
  const [replaceFile, setReplaceFile] = useState<DigitalFile | null>(null);
  const [replaceFileInput, setReplaceFileInput] = useState<File | null>(null);
  const [replaceNotify, setReplaceNotify] = useState(true);
  const [replaceAffectedCount, setReplaceAffectedCount] = useState<number | null>(null);
  const [replaceStep, setReplaceStep] = useState<"select" | "uploading" | "done">("select");
  const [replaceProgress, setReplaceProgress] = useState(0);
  const [replacePhase, setReplacePhase] = useState<"starting" | "uploading" | "finalizing">("starting");
  const [replaceNote, setReplaceNote] = useState<string | null>(null);
  // Per-file access codes: "Create code" on a row opens the Access Codes
  // dialog with only that file ticked; the row lists the codes that unlock it.
  const [codeForFileId, setCodeForFileId] = useState<string | null>(null);
  const clearCodeForFile = useCallback(() => setCodeForFileId(null), []);
  const [accessCodes, setAccessCodes] = useState<{ id: string; code: string; name: string; isActive: boolean; digitalFileIds: string[] }[]>([]);
  const [backerReport, setBackerReport] = useState<BackerReportSummary | null>(null);
  const [codesRefresh, setCodesRefresh] = useState(0);
  const bumpCodes = useCallback(() => setCodesRefresh((n) => n + 1), []);
  const codesForFile = (fileId: string) => accessCodes.filter((c) => c.digitalFileIds.includes(fileId));

  const handleBlastNotifications = async () => {
    if (!projectId) {
      toast.error("No project selected");
      return;
    }

    setIsBlastingEmails(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/digital", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          projectId,
          action: "blast_notifications",
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to send notifications");
      }

      const sent = data.emailsSent ?? data.count ?? 0;
      if (sent > 0) {
        toast.success(`Queued ${sent} delivery notification email${sent === 1 ? "" : "s"}`);
      } else {
        toast.info("No backers to notify — no digital files have been distributed yet");
      }
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to send notifications");
    } finally {
      setIsBlastingEmails(false);
    }
  };

  const handleStartAllDistributions = async () => {
    if (!projectId) {
      toast.error("No project selected");
      return;
    }

    const pendingRules = distributionRules.filter(r => r.status === "not_started");
    if (pendingRules.length === 0) {
      toast.info("No distributions to start");
      return;
    }

    setIsStartingDistributions(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/digital", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          projectId,
          action: "start_all_distributions",
          ruleIds: pendingRules.map(r => r.id),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to start distributions");
      }

      toast.success(`Started ${pendingRules.length} distribution${pendingRules.length !== 1 ? 's' : ''}`);
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to start distributions");
    } finally {
      setIsStartingDistributions(false);
    }
  };

  const handleRefreshRule = async (ruleId: string) => {
    if (!projectId) return;

    setRefreshingRuleId(ruleId);
    try {
      const res = await fetch(`/api/creator/indiekit/digital?projectId=${projectId}&ruleId=${ruleId}`);

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to refresh status");
      }

      toast.success("Status refreshed");
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to refresh status");
    } finally {
      setRefreshingRuleId(null);
    }
  };

  const handleDeleteRule = async (rule: DistributionRule) => {
    if (!projectId) return;

    setDeletingRuleId(rule.id);
    try {
      const res = await apiFetch(`/api/creator/indiekit/digital?projectId=${projectId}&ruleId=${rule.id}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to delete rule");
      }

      toast.success(`Deleted rule "${rule.name}"`);
      setConfirmDeleteRule(null);
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete rule");
    } finally {
      setDeletingRuleId(null);
    }
  };

  const handleDistributeFile = async (file: DigitalFile) => {
    if (!projectId) {
      toast.error("No project selected");
      return;
    }

    setDistributingFileId(file.id);
    try {
      const res = await apiFetch("/api/creator/indiekit/digital", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          projectId,
          action: "distribute_file",
          fileId: file.id,
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to distribute file");
      }

      toast.success(`Distributing "${file.name}" to ${file.totalEligible - file.distributedTo} backers`);
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to distribute file");
    } finally {
      setDistributingFileId(null);
    }
  };

  const handleDeleteFile = async (file: DigitalFile) => {
    if (!projectId) return;

    setDeletingFileId(file.id);
    try {
      const res = await apiFetch(`/api/creator/digital-files?fileId=${file.id}`, {
        method: "DELETE",
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to delete file");
      }

      toast.success(`Deleted "${file.name}"`);
      setConfirmDeleteFile(null);
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete file");
    } finally {
      setDeletingFileId(null);
    }
  };

  const openReplaceDialog = (file: DigitalFile) => {
    setReplaceFile(file);
    setReplaceFileInput(null);
    setReplaceNotify(true);
    setReplaceAffectedCount(null);
    setReplaceStep("select");
    setReplaceProgress(0);
    setReplaceNote(null);
  };

  const handleReplaceUpload = async () => {
    if (!replaceFile || !replaceFileInput || !projectId) return;

    setReplaceStep("uploading");
    setReplaceProgress(1);
    setReplaceNote(null);

    try {
      // Same chunked, same-origin, resumable path as new uploads. The old
      // flow PUT the whole file from the browser straight to R2, which
      // home networks and browsers often refuse ("network error", nothing
      // in our logs).
      const result = await uploadDigitalFileChunked({
        file: replaceFileInput,
        projectId,
        replaceOfFileId: replaceFile.id,
        notifyBackers: replaceNotify,
        onProgress: setReplaceProgress,
        onPhase: (phase) => setReplacePhase(phase),
        onNote: setReplaceNote,
      });
      setReplaceAffectedCount(result.affectedCount ?? null);
      setReplaceProgress(100);
      setReplaceStep("done");
      toast.success(
        result.notifiedCount
          ? `"${replaceFile.name}" replaced — ${result.notifiedCount} backer${result.notifiedCount === 1 ? "" : "s"} notified`
          : `"${replaceFile.name}" replaced successfully`
      );
      onRefresh?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Replace failed";
      const resumable = err instanceof ChunkedUploadError && err.resumable;
      toast.error(message);
      setReplaceNote(resumable ? `${message}. Your progress is saved — click Replace again to resume.` : message);
      setReplaceStep("select");
      setReplaceProgress(0);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <div className="flex items-center gap-3">
          <Download className="h-6 w-6 text-teal-600" />
          <div>
            <h3 className="text-lg font-semibold">Digital Downloads</h3>
            <p className="text-sm text-muted-foreground">Manage and distribute digital rewards</p>
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => window.open("/indiekit-handbook?tab=digital-delivery", "_blank")}>
            Learn More
          </Button>
          <Button variant="outline" onClick={() => setShowViewDownloads(true)}>
            <Eye className="h-4 w-4 mr-2" />
            View Downloads ({digitalFiles.length})
          </Button>
          <Button onClick={onOpenUploadDialog} className="bg-teal-600 hover:bg-teal-700">
            <Plus className="h-4 w-4 mr-2" />
            Create
          </Button>
        </div>
      </div>

      {/* Retroactive Notification Banner */}
      <Card className="bg-muted/50 border-teal-500/30">
        <CardContent className="py-6 text-center">
          <h3 className="text-base font-semibold text-foreground mb-1">
            Resend Delivery Notifications
          </h3>
          <p className="text-sm text-muted-foreground mb-4 max-w-md mx-auto">
            Retroactively email every backer who already received their digital files,
            letting them know their downloads are ready. Useful if notifications
            weren&apos;t sent during the original distribution.
          </p>
          <Button
            className="bg-teal-600 hover:bg-teal-700"
            onClick={handleBlastNotifications}
            disabled={isBlastingEmails}
          >
            {isBlastingEmails ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Sending...
              </>
            ) : (
              <>
                <Mail className="h-4 w-4 mr-2" />
                Send Delivery Emails to All Fulfilled Backers
              </>
            )}
          </Button>
        </CardContent>
      </Card>

      {/* Distribution Rules */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <div>
            <CardTitle>Distribution Rules</CardTitle>
            <CardDescription>Configure automatic file distribution based on order contents</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon" title="Distribution rules help you automatically send files to backers based on their order contents.">
              <HelpCircle className="h-4 w-4" />
            </Button>
            <Button onClick={onOpenDistributionDialog} variant="outline">
              <Plus className="h-4 w-4 mr-2" />
              Create Rule
            </Button>
          </div>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          {/* Process Distribution Button - only show when there are pending rules */}
          {distributionRules.filter(r => r.status === "not_started").length > 0 && (
            <div className="mb-6 p-4 bg-teal-50 dark:bg-teal-950/20 border border-teal-200 dark:border-teal-800 rounded-lg">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="font-medium text-teal-900 dark:text-teal-100">Ready to distribute</h4>
                  <p className="text-sm text-teal-700 dark:text-teal-300">
                    {distributionRules.filter(r => r.status === "not_started").length} distribution rule{distributionRules.filter(r => r.status === "not_started").length !== 1 ? 's' : ''} ready to process
                  </p>
                </div>
                <Button
                  className="bg-teal-600 hover:bg-teal-700"
                  disabled={isStartingDistributions}
                  onClick={handleStartAllDistributions}
                >
                  {isStartingDistributions ? (
                    <>
                      <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      Processing...
                    </>
                  ) : (
                    <>
                      <Send className="h-4 w-4 mr-2" />
                      Process Distribution
                    </>
                  )}
                </Button>
              </div>
            </div>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[60%]">Distribution Rule</TableHead>
                <TableHead>Distributed</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-10"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {distributionRules.map((rule) => (
                <TableRow key={rule.id}>
                  <TableCell>
                    <div>
                      <p className="font-medium">{rule.name}</p>
                      <p className="text-sm text-muted-foreground">
                        If <Badge variant="secondary" className="mx-1">{rule.triggerProduct}</Badge>
                        is in the order, distribute {rule.distributeFile}.
                      </p>
                      <p className="text-xs text-muted-foreground mt-1">
                        {rule.requiresPayment ? "Lockdown/Payment required." : "Lockdown/Payment is not required."}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell>
                    {rule.distributedCount} files
                  </TableCell>
                  <TableCell>
                    <div>
                      <Badge className={cn(
                        rule.status === "started" && "bg-green-100 text-green-700",
                        rule.status === "not_started" && "bg-gray-100 text-gray-700",
                        rule.status === "completed" && "bg-blue-100 text-blue-700"
                      )}>
                        {rule.status === "started" ? "Started" : rule.status === "completed" ? "Completed" : "Not Started"}
                      </Badge>
                      {rule.startedAt && (
                        <p className="text-xs text-muted-foreground mt-1">{rule.startedAt}</p>
                      )}
                      {rule.status === "started" && (
                        <Button
                          variant="link"
                          size="sm"
                          className="text-teal-600 p-0 h-auto mt-1"
                          onClick={() => handleRefreshRule(rule.id)}
                          disabled={refreshingRuleId === rule.id}
                        >
                          {refreshingRuleId === rule.id ? "Refreshing..." : "Refresh"}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setConfirmDeleteRule(rule)}
                      disabled={deletingRuleId === rule.id}
                    >
                      {deletingRuleId === rule.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>

          {distributionRules.length === 0 && (
            <div className="text-center py-12">
              <FileText className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
              <h3 className="font-semibold mb-2">No distribution rules</h3>
              <p className="text-sm text-muted-foreground mb-4">
                Create rules to automatically distribute files to eligible backers
              </p>
              <Button onClick={onOpenDistributionDialog}>
                <Plus className="h-4 w-4 mr-2" />
                Create Distribution Rule
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Kickstarter Digital Backer Pull In: import the backer report, and the
          matching, the access code and the backer instructions follow from it.
          Every access code for the campaign, automatic or hand-made, lives in
          this one card. */}
      <KickstarterBackersCard projectId={projectId} onSummaryChange={setBackerReport} onCodeChange={bumpCodes}>
        <AccessCodesCard
          embedded
          refreshKey={codesRefresh}
          projectId={projectId}
          digitalFiles={digitalFiles}
          createForFileId={codeForFileId}
          onCreateHandled={clearCodeForFile}
          onCodesLoaded={setAccessCodes}
          backerReport={backerReport}
        />
      </KickstarterBackersCard>

      {/* Uploaded Files */}
      <Card>
        <CardHeader>
          <CardTitle>Uploaded Files</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="space-y-4">
            {digitalFiles.map((file) => (
              <div key={file.id} className="flex items-start justify-between rounded-lg border p-4">
                <div className="flex items-start gap-4">
                  <div className="h-12 w-12 rounded-lg bg-purple-100 flex items-center justify-center">
                    <FileText className="h-6 w-6 text-purple-600" />
                  </div>
                  <div>
                    <h4 className="font-medium flex items-center gap-2 flex-wrap">
                      {file.name}
                      {file.uploadStatus === "UPLOADING" && (
                        <Badge variant="outline" className="border-amber-400 text-amber-700 bg-amber-50">
                          Upload incomplete
                        </Badge>
                      )}
                      {file.uploadStatus === "FAILED" && (
                        <Badge variant="outline" className="border-red-400 text-red-700 bg-red-50">
                          Upload failed
                        </Badge>
                      )}
                    </h4>
                    <p className="text-sm text-muted-foreground">{file.size} · {file.type}</p>
                    {file.uploadStatus === "UPLOADING" ? (
                      <p className="text-xs text-amber-700 mt-1">
                        Not yet available to backers. Click Create, pick this same file again and it resumes where it left off.
                      </p>
                    ) : file.uploadStatus === "FAILED" ? (
                      <p className="text-xs text-red-700 mt-1">
                        Delete this entry and upload the file again.
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground mt-1">
                        Uploaded {file.uploadedAt}
                      </p>
                    )}
                    {codesForFile(file.id).length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 mt-2">
                        <KeyRound className="h-3.5 w-3.5 text-teal-600" />
                        {codesForFile(file.id).map((c) => (
                          <code
                            key={c.id}
                            title={`${c.name}${c.isActive ? "" : " (off)"}`}
                            className={cn("rounded bg-muted px-1.5 py-0.5 text-xs font-mono tracking-wider", !c.isActive && "line-through opacity-60")}
                          >
                            {c.code}
                          </code>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-sm font-medium">
                    {file.distributedTo}/{file.totalEligible} distributed
                  </p>
                  <Progress
                    value={(file.distributedTo / file.totalEligible) * 100}
                    className="h-2 w-32 mt-2"
                  />
                  <div className="flex gap-2 mt-3">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleDistributeFile(file)}
                      disabled={
                        distributingFileId === file.id ||
                        file.distributedTo >= file.totalEligible ||
                        (file.uploadStatus ?? "READY") !== "READY"
                      }
                    >
                      {distributingFileId === file.id ? (
                        <>
                          <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                          Distributing...
                        </>
                      ) : (
                        <>
                          <Send className="h-4 w-4 mr-2" />
                          Distribute
                        </>
                      )}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => openReplaceDialog(file)}
                      title="Replace with corrected version"
                      disabled={(file.uploadStatus ?? "READY") !== "READY"}
                    >
                      <RefreshCw className="h-4 w-4 mr-2" />
                      Replace
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setCodeForFileId(file.id)}
                      title="Create an access code that unlocks only this file"
                      disabled={(file.uploadStatus ?? "READY") !== "READY"}
                    >
                      <KeyRound className="h-4 w-4 mr-2" />
                      Create code
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirmDeleteFile(file)}
                      disabled={deletingFileId === file.id}
                    >
                      {deletingFileId === file.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </Button>
                  </div>
                </div>
              </div>
            ))}

            {digitalFiles.length === 0 && (
              <div className="text-center py-12">
                <Download className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
                <h3 className="font-semibold mb-2">No digital files yet</h3>
                <p className="text-sm text-muted-foreground">
                  Use the <span className="font-medium">Create</span> button above to upload files for distribution.
                </p>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* View Downloads Dialog */}
      <Dialog open={showViewDownloads} onOpenChange={setShowViewDownloads}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Digital Downloads</DialogTitle>
            <DialogDescription>
              All uploaded digital files for distribution
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[400px] overflow-y-auto space-y-3">
            {digitalFiles.map((file) => (
              <div key={file.id} className="flex items-center justify-between p-3 border rounded-lg">
                <div className="flex items-center gap-3">
                  <div className="relative">
                    <FileText className="h-5 w-5 text-purple-600" />
                  </div>
                  <div>
                    <p className="font-medium">{file.name}</p>
                    <p className="text-xs text-muted-foreground">{file.size} · {file.type}</p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <p className="text-sm">{file.distributedTo}/{file.totalEligible} distributed</p>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 text-red-500 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
                    onClick={() => setConfirmDeleteFile(file)}
                    disabled={deletingFileId === file.id}
                    title={`Delete ${file.name}`}
                  >
                    {deletingFileId === file.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Trash2 className="h-4 w-4" />
                    )}
                  </Button>
                </div>
              </div>
            ))}
            {digitalFiles.length === 0 && (
              <p className="text-center text-muted-foreground py-8">No files uploaded yet</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowViewDownloads(false)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Delete Rule Dialog */}
      <Dialog open={!!confirmDeleteRule} onOpenChange={(open) => !open && setConfirmDeleteRule(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500" />
              Delete Distribution Rule?
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete &quot;{confirmDeleteRule?.name}&quot;?
              This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteRule(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => confirmDeleteRule && handleDeleteRule(confirmDeleteRule)}
              disabled={deletingRuleId === confirmDeleteRule?.id}
            >
              {deletingRuleId === confirmDeleteRule?.id ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                "Delete"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Replace File Dialog */}
      <Dialog open={!!replaceFile} onOpenChange={(open) => { if (!open && replaceStep !== "uploading") { setReplaceFile(null); } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RefreshCw className="h-5 w-5 text-teal-600" />
              Replace File
            </DialogTitle>
            <DialogDescription>
              Upload a corrected version of <strong>{replaceFile?.name}</strong>.
              Backers will automatically receive the updated file — no redistribution needed.
            </DialogDescription>
          </DialogHeader>

          {replaceStep === "select" && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="replace-file-input">Select replacement file</Label>
                <Input
                  id="replace-file-input"
                  type="file"
                  onChange={(e) => setReplaceFileInput(e.target.files?.[0] ?? null)}
                  accept=".pdf,.epub,.zip,.mp3"
                />
                {replaceNote && replaceStep === "select" && (
                  <p className="text-xs text-red-600">{replaceNote}</p>
                )}
                {replaceFileInput && (
                  <p className="text-xs text-muted-foreground">
                    {replaceFileInput.name} — {(replaceFileInput.size / 1024 / 1024).toFixed(1)} MB
                  </p>
                )}
              </div>
              <div className="flex items-center gap-3 p-3 rounded-lg bg-muted/50">
                <Checkbox
                  id="replace-notify"
                  checked={replaceNotify}
                  onCheckedChange={(v) => setReplaceNotify(!!v)}
                />
                <Label htmlFor="replace-notify" className="text-sm cursor-pointer">
                  Email backers who already received this file
                </Label>
              </div>
              {replaceNotify && (
                <p className="text-xs text-muted-foreground">
                  Backers with existing downloads will receive an email letting them know a corrected version is available.
                </p>
              )}
            </div>
          )}

          {replaceStep === "uploading" && (
            <div className="space-y-4 py-2">
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 animate-spin text-teal-600" />
                <span className="text-sm">
                  {replacePhase === "starting"
                    ? "Preparing upload…"
                    : replacePhase === "finalizing"
                      ? "Swapping in the new file…"
                      : `Uploading file… ${replaceProgress}%`}
                </span>
              </div>
              <Progress value={replaceProgress} className="h-2" />
              {replaceNote && <p className="text-xs text-muted-foreground">{replaceNote}</p>}
            </div>
          )}

          {replaceStep === "done" && (
            <div className="space-y-3 py-2">
              <div className="flex items-center gap-3 text-green-600">
                <div className="h-8 w-8 rounded-full bg-green-100 flex items-center justify-center">✓</div>
                <span className="font-medium">File replaced successfully</span>
              </div>
              {replaceAffectedCount !== null && (
                <p className="text-sm text-muted-foreground">
                  {replaceAffectedCount} backer{replaceAffectedCount !== 1 ? "s" : ""} will see the updated file.
                  {replaceNotify && replaceAffectedCount > 0 && " Notification emails have been sent."}
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            {replaceStep === "select" && (
              <>
                <Button variant="outline" onClick={() => setReplaceFile(null)}>Cancel</Button>
                <Button
                  className="bg-teal-600 hover:bg-teal-700"
                  onClick={handleReplaceUpload}
                  disabled={!replaceFileInput}
                >
                  <RefreshCw className="h-4 w-4 mr-2" />
                  Upload Replacement
                </Button>
              </>
            )}
            {replaceStep === "done" && (
              <Button onClick={() => setReplaceFile(null)}>Close</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirm Delete File Dialog */}
      <Dialog open={!!confirmDeleteFile} onOpenChange={(open) => !open && setConfirmDeleteFile(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5 text-red-500" />
              Delete File?
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete &quot;{confirmDeleteFile?.name}&quot;?
              This will remove the file from all pending distributions.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmDeleteFile(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => confirmDeleteFile && handleDeleteFile(confirmDeleteFile)}
              disabled={deletingFileId === confirmDeleteFile?.id}
            >
              {deletingFileId === confirmDeleteFile?.id ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Deleting...
                </>
              ) : (
                "Delete"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
