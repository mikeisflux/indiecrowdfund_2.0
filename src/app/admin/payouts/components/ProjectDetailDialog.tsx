"use client";

import { useState } from "react";
import Image from "next/image";
import {
  ArrowLeft,
  User,
  Building,
  CheckCircle,
  Clock,
  CreditCard,
  Loader2,
  XCircle,
  AlertCircle,
  AlertTriangle,
  RotateCcw,
  DollarSign,
  Eye,
  FileCheck,
  FileClock,
  Send,
} from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { format } from "date-fns";
import { CreatorProject } from "./types";
import { getSettlementBadge } from "./SettlementBadge";
import { RecoupPanel } from "./RecoupPanel";
import { CreatorFundedRefundsPanel } from "./CreatorFundedRefundsPanel";

interface ProjectDetailDialogProps {
  selectedProject: CreatorProject | null;
  onClose: () => void;
  /** Called after a recovery / write-off so the listing reloads. */
  onRecovered?: () => void;
  onViewBankDetails: (bankAccountId: string) => void;
  onCreateSettlement: (amount: string) => void;
  formatCurrency: (amount: number) => string;
}

export function ProjectDetailDialog({
  selectedProject,
  onClose,
  onRecovered,
  onViewBankDetails,
  onCreateSettlement,
  formatCurrency,
}: ProjectDetailDialogProps) {
  const [sendingRequest, setSendingRequest] = useState(false);

  // Full chargeback-card reveal (decrypted server-side, audit-logged).
  interface RevealedCard {
    vaultOnly?: boolean;
    vaultId?: string | null;
    cardNumber?: string;
    expMonth?: string | number;
    expYear?: string | number;
    cvc?: string | null;
    billingName?: string | null;
    billingLine1?: string | null;
    billingLine2?: string | null;
    billingCity?: string | null;
    billingState?: string | null;
    billingZip?: string | null;
    billingCountry?: string | null;
    lastFour?: string;
    brand?: string | null;
  }
  const [revealedCard, setRevealedCard] = useState<RevealedCard | null>(null);
  const [revealedForProject, setRevealedForProject] = useState<string | null>(null);
  const [isRevealing, setIsRevealing] = useState(false);

  // Closing the dialog drops the decrypted card from state. Without this,
  // reopening the same project showed the PAN again with no fresh reveal —
  // and no new CHARGEBACK_CARD_VIEW audit event.
  const handleClose = () => {
    setRevealedCard(null);
    setRevealedForProject(null);
    onClose();
  };

  const handleRevealCard = async (projectId: string) => {
    if (revealedForProject === projectId && revealedCard) {
      // Toggle off
      setRevealedCard(null);
      setRevealedForProject(null);
      return;
    }
    setIsRevealing(true);
    try {
      const res = await apiFetch(`/api/projects/${projectId}/chargeback-card`, {
        method: "PUT",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load card details");
      setRevealedCard(data);
      setRevealedForProject(projectId);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load card details");
    } finally {
      setIsRevealing(false);
    }
  };

  const formatCardNumber = (num?: string) =>
    num ? num.replace(/(.{4})/g, "$1 ").trim() : "";
  // projectId -> creator email the request was sent to (this admin session
  // only). The dialog stays mounted across project selections, so track
  // per-project rather than a single flag.
  const [sentRequests, setSentRequests] = useState<Record<string, string>>({});

  // Balance recovery: charge the creator's card for what they owe, or write
  // off an admin-owned campaign's loss. Both reload the listing afterwards.
  const [reconciling, setReconciling] = useState(false);
  const [writeOffReason, setWriteOffReason] = useState("");
  const [settlementBusy, setSettlementBusy] = useState<string | null>(null);

  // Wires go out by hand; the record is updated here afterwards. There was
  // no way to do that from this dialog, so settlements sat PENDING forever
  // after the money had long since arrived.
  const updateSettlement = async (settlementId: string, action: "PROCESS" | "COMPLETE" | "FAIL", notes?: string) => {
    if (!selectedProject) return;
    setSettlementBusy(settlementId);
    try {
      const endpoint =
        selectedProject.paymentProcessor === "WHOP" ? "/api/admin/payouts/whop" : "/api/admin/payouts/divinitycoin";
      const res = await apiFetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settlementId, action, ...(notes ? { adminNotes: notes } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not update settlement");
      toast.success(
        action === "COMPLETE" ? "Settlement marked completed" : action === "PROCESS" ? "Marked as sent" : "Settlement marked failed"
      );
      onRecovered?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update settlement");
    } finally {
      setSettlementBusy(null);
    }
  };

  const [windDownOpen, setWindDownOpen] = useState(false);
  const [windDownReason, setWindDownReason] = useState("");
  const [windDownConfirm, setWindDownConfirm] = useState("");
  const [windingDown, setWindingDown] = useState(false);

  const windDown = async (projectId: string) => {
    if (!windDownReason.trim()) {
      toast.error("Give the creator a reason");
      return;
    }
    if (windDownConfirm.trim().toUpperCase() !== "REFUND") {
      toast.error('Type REFUND to confirm');
      return;
    }
    setWindingDown(true);
    try {
      const res = await apiFetch(`/api/admin/projects/${projectId}/wind-down`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: windDownReason.trim(), notifyCreator: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Wind-down failed");
      const parts = [
        `${(data.dcRefunded || 0) + (data.whopRefunded || 0)} refunded ($${(Number(data.dcRefundedAmount || 0) + Number(data.whopRefundedAmount || 0)).toFixed(2)})`,
        `${(data.dcPendingCancelled || 0) + (data.stripeCancelled || 0) + (data.paypalCancelled || 0) + (data.whopPendingCancelled || 0)} uncharged pledges released`,
        `${data.backersEmailed} backers emailed`,
        data.creatorEmailed ? "creator emailed" : "creator NOT emailed",
      ];
      toast.success(`Campaign closed — ${parts.join(", ")}`);
      if (data.dcRefundFailed > 0) toast.error(`${data.dcRefundFailed} refund(s) failed at DivinityCoin — use Retry refunds on this campaign`);
      if (data.whopNeedsManualRefund > 0) toast.warning(`${data.whopNeedsManualRefund} Whop payment(s) could not be refunded automatically. Use Retry refunds, or reverse them in the Whop dashboard`);
      setWindDownOpen(false);
      setWindDownReason("");
      setWindDownConfirm("");
      onRecovered?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Wind-down failed");
    } finally {
      setWindingDown(false);
    }
  };
  const recover = async (projectId: string) => {
    setReconciling(true);
    try {
      const res = await apiFetch("/api/admin/chargeback-recoups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "recover", projectId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Recovery failed");
      if (data.charged > 0) toast.success(`Charged the creator's card — ${data.charged} recoup(s) collected`);
      else if (data.stillOpen > 0) toast.info(`Recoup opened (${data.stillOpen} waiting on the creator's card)`);
      else toast.info("Nothing owed to recover");
      onRecovered?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Recovery failed");
    } finally {
      setReconciling(false);
    }
  };
  const writeOff = async (projectId: string) => {
    if (!writeOffReason.trim()) {
      toast.error("Give a reason for the write-off");
      return;
    }
    setReconciling(true);
    try {
      const res = await apiFetch("/api/admin/chargeback-recoups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "write-off", projectId, reason: writeOffReason.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Write-off failed");
      toast.success(`Wrote off ${formatCurrency(data.amount)} as an internal loss`);
      setWriteOffReason("");
      onRecovered?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Write-off failed");
    } finally {
      setReconciling(false);
    }
  };

  const sendAgreementRequest = async (projectId: string) => {
    if (sendingRequest) return;
    setSendingRequest(true);
    try {
      const res = await apiFetch("/api/admin/grant-agreement-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error || "Failed to send the agreement request");
        return;
      }
      setSentRequests((prev) => ({ ...prev, [projectId]: data?.to || "creator" }));
      toast.success(`Grant agreement request emailed to ${data?.to || "the creator"}`);
    } catch {
      toast.error("Failed to send the agreement request");
    } finally {
      setSendingRequest(false);
    }
  };

  return (
    <Dialog open={!!selectedProject} onOpenChange={handleClose}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        {selectedProject && (
          <>
            <DialogHeader>
              <div className="flex items-center gap-2 text-muted-foreground text-sm mb-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2"
                  onClick={handleClose}
                >
                  <ArrowLeft className="w-3 h-3 mr-1" />
                  Back
                </Button>
              </div>
              <DialogTitle className="flex items-center gap-3">
                {selectedProject.imageUrl && (
                  <Image
                    src={selectedProject.imageUrl}
                    alt={selectedProject.title}
                    width={64}
                    height={48}
                    className="w-16 h-12 rounded object-cover"
                  />
                )}
                <div>
                  <span className="block">{selectedProject.title}</span>
                  <span className="text-sm font-normal text-muted-foreground">
                    by {selectedProject.creator.name || "Unknown"}
                  </span>
                </div>
              </DialogTitle>
            </DialogHeader>

            <div className="space-y-6 mt-4">
              {/* Payout Status */}
              <div className="flex items-center justify-between p-4 rounded-lg bg-muted/50 dark:bg-zinc-800">
                <div>
                  <p className="text-sm text-muted-foreground">Payout Status</p>
                  <div className="mt-1">{getSettlementBadge(selectedProject.settlementStatus)}</div>
                </div>
                <div className="text-right">
                  <p className="text-sm text-muted-foreground">
                    {selectedProject.remainingAmount < 0 ? "Creator Owes Back" : "Remaining to Pay"}
                  </p>
                  <p className={`text-2xl font-bold ${
                    selectedProject.remainingAmount < 0 ? "text-red-600" :
                    selectedProject.remainingAmount > 0 ? "text-yellow-600" : "text-emerald-600"
                  }`}>
                    {selectedProject.remainingAmount < 0
                      ? `-${formatCurrency(Math.abs(selectedProject.remainingAmount))}`
                      : formatCurrency(selectedProject.remainingAmount)
                    }
                  </p>
                </div>
              </div>

              {/* Overpaid: recover from the creator's card, or write off an admin-owned campaign */}
              {selectedProject.remainingAmount < 0 && (
                <Alert className="border-red-200 bg-red-50">
                  <AlertTriangle className="h-4 w-4 text-red-600" />
                  <AlertTitle className="text-red-800">Creator Owes {formatCurrency(Math.abs(selectedProject.remainingAmount))}</AlertTitle>
                  <AlertDescription className="text-red-700 space-y-2">
                    <p>
                      Paid out, then refunds or chargebacks took money back.
                      {selectedProject.recoupHoldback
                        ? ` ${formatCurrency(selectedProject.recoupHoldback)} is already queued against the creator's card (see Chargeback Recoups below).`
                        : ""}
                    </p>
                    {selectedProject.creatorIsAdmin ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-xs">Admin-owned campaign — never charged. Reconcile it as an internal loss:</span>
                        <Input
                          value={writeOffReason}
                          onChange={(e) => setWriteOffReason(e.target.value)}
                          placeholder="Reason (required)"
                          className="h-8 w-56 bg-white"
                          maxLength={200}
                        />
                        <Button size="sm" variant="destructive" disabled={reconciling} onClick={() => writeOff(selectedProject.id)}>
                          {reconciling ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                          Write off &amp; zero balance
                        </Button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Button size="sm" variant="destructive" disabled={reconciling} onClick={() => recover(selectedProject.id)}>
                          {reconciling ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                          Recover from creator&apos;s card
                        </Button>
                        {!selectedProject.chargebackCard?.vaultTokenized && (
                          <span className="text-xs">
                            No verified card yet — this opens the recoup now and charges automatically the moment the creator re-enters their card.
                          </span>
                        )}
                      </div>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {/* Close a campaign that isn't worth processing and give the money back */}
              {["LIVE", "FUNDED", "APPROVED", "SUBMITTED"].includes(selectedProject.status) &&
                !(selectedProject.amountSettled > 0) && (
                  <Alert className="border-amber-200 bg-amber-50">
                    <AlertTriangle className="h-4 w-4 text-amber-600" />
                    <AlertTitle className="text-amber-900">Wind down &amp; refund all backers</AlertTitle>
                    <AlertDescription className="text-amber-900 space-y-2">
                      <p className="text-xs">
                        For a campaign that raised so little that processing it would cost more than it made. Refunds every
                        charged pledge, releases every uncharged one, emails each backer, and sends the creator a courteous
                        note. Not reversible.
                      </p>
                      {windDownOpen ? (
                        <div className="space-y-2 pt-1">
                          <Input
                            value={windDownReason}
                            onChange={(e) => setWindDownReason(e.target.value)}
                            placeholder="Note to the creator (required) — e.g. raised far below the costs of processing it"
                            className="h-8 bg-white"
                            maxLength={500}
                          />
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              value={windDownConfirm}
                              onChange={(e) => setWindDownConfirm(e.target.value)}
                              placeholder="Type REFUND to confirm"
                              className="h-8 w-48 bg-white font-mono"
                            />
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={windingDown || windDownConfirm.trim().toUpperCase() !== "REFUND" || !windDownReason.trim()}
                              onClick={() => windDown(selectedProject.id)}
                            >
                              {windingDown ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                              Close campaign &amp; refund {selectedProject.backerCount} backer{selectedProject.backerCount === 1 ? "" : "s"}
                            </Button>
                            <Button size="sm" variant="ghost" disabled={windingDown} onClick={() => setWindDownOpen(false)}>
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <Button size="sm" variant="outline" className="border-amber-400" onClick={() => setWindDownOpen(true)}>
                          Wind down this campaign…
                        </Button>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

              {/* Written-off losses on admin-owned campaigns: shown in red, balance reads zero */}
              {!!selectedProject.writtenOff && selectedProject.writtenOff > 0 && (
                <Alert className="border-red-200 bg-white">
                  <AlertTriangle className="h-4 w-4 text-red-600" />
                  <AlertTitle className="text-red-800">Internal loss: -{formatCurrency(selectedProject.writtenOff)}</AlertTitle>
                  <AlertDescription className="text-muted-foreground">
                    Written off on this admin-owned campaign and handled internally. The balance above is credited back to zero.
                  </AlertDescription>
                </Alert>
              )}

              {/* No Bank Warning */}
              {!selectedProject.hasBank && (
                <Alert variant="destructive">
                  <AlertCircle className="h-4 w-4" />
                  <AlertTitle>No Bank Account</AlertTitle>
                  <AlertDescription>
                    This creator has not added a bank account. Contact them to add their bank details before processing payout.
                  </AlertDescription>
                </Alert>
              )}

              {/* Grant Agreement */}
              <div>
                <h4 className="font-medium mb-3">Grant Agreement</h4>
                {selectedProject.grantAgreement?.signed ? (
                  <div className="p-4 rounded-lg border border-emerald-200 bg-emerald-50/50 dark:border-emerald-900 dark:bg-emerald-900/10">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-emerald-100 dark:bg-emerald-900/40 flex items-center justify-center shrink-0">
                        <FileCheck className="w-4 h-4 text-emerald-600" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-medium text-sm">
                          Signed
                          {selectedProject.grantAgreement.acceptedAt &&
                            ` on ${format(new Date(selectedProject.grantAgreement.acceptedAt), "MMM d, yyyy")}`}
                          {selectedProject.grantAgreement.version &&
                            ` (v${selectedProject.grantAgreement.version})`}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {selectedProject.grantAgreement.taxLegalName || "No legal name on file"}
                          {selectedProject.grantAgreement.taxEntityType &&
                            ` · ${selectedProject.grantAgreement.taxEntityType.charAt(0)}${selectedProject.grantAgreement.taxEntityType.slice(1).toLowerCase()}`}
                          {selectedProject.grantAgreement.taxIdLast4 &&
                            ` · TIN ****${selectedProject.grantAgreement.taxIdLast4}`}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="p-4 rounded-lg border border-amber-200 bg-amber-50/50 dark:border-amber-900 dark:bg-amber-900/10">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-full bg-amber-100 dark:bg-amber-900/40 flex items-center justify-center shrink-0">
                          <FileClock className="w-4 h-4 text-amber-600" />
                        </div>
                        <div className="min-w-0">
                          <p className="font-medium text-sm">Not signed</p>
                          <p className="text-xs text-muted-foreground">
                            {sentRequests[selectedProject.id]
                              ? `Request emailed to ${sentRequests[selectedProject.id]}`
                              : "A signed agreement (with tax info) is required before a payout can be created."}
                          </p>
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={sendingRequest}
                        onClick={() => sendAgreementRequest(selectedProject.id)}
                      >
                        {sendingRequest ? (
                          <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        ) : (
                          <Send className="w-4 h-4 mr-2" />
                        )}
                        {sentRequests[selectedProject.id] ? "Resend request" : "Send agreement request"}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Fee Breakdown */}
              <div>
                <h4 className="font-medium mb-3">Financial Summary</h4>
                <div className="space-y-2 text-sm bg-muted/50 dark:bg-zinc-800 rounded-lg p-4">
                  <div className="flex justify-between">
                    <span>Total Raised (Completed Pledges)</span>
                    <span className="font-medium">{formatCurrency(selectedProject.totalRaised)}</span>
                  </div>
                  {(selectedProject.collectedOnWhop ?? 0) > 0 && (
                    <p className="text-xs text-amber-600 dark:text-amber-400">
                      This is only the money Divinity Payments collected. Another{" "}
                      {formatCurrency(selectedProject.collectedOnWhop ?? 0)} was collected through Whop and is paid
                      out from the Whop tab.
                    </p>
                  )}
                  {selectedProject.campaignProcessor && selectedProject.campaignProcessor !== "WHOP" && (
                    <p className="text-xs text-amber-600 dark:text-amber-400">
                      This is only the money Whop collected for this campaign.
                      {(selectedProject.collectedElsewhere ?? 0) > 0 &&
                        ` Another ${formatCurrency(selectedProject.collectedElsewhere ?? 0)} is on the campaign's original processor and is paid out from its own tab.`}
                    </p>
                  )}
                  {selectedProject.bankDetailsFromDivinityPayments && (
                    <p className="text-xs text-muted-foreground">
                      The creator&apos;s bank details are the ones saved for Divinity Payments. They are copied to the
                      Whop payout account when you create the first settlement.
                    </p>
                  )}
                  {selectedProject.totalRefunded > 0 && (
                    <>
                      {selectedProject.fullRefundTotal > 0 && (
                        <div className="flex justify-between text-red-500">
                          <span>Full Refunds ({selectedProject.fullRefundCount} pledge{selectedProject.fullRefundCount !== 1 ? "s" : ""})</span>
                          <span>already excluded</span>
                        </div>
                      )}
                      {selectedProject.partialRefundTotal > 0 && (
                        <div className="flex justify-between text-red-500">
                          <span>Partial Refunds ({selectedProject.partialRefundCount})</span>
                          <span>-{formatCurrency(selectedProject.partialRefundTotal)}</span>
                        </div>
                      )}
                      <div className="flex justify-between font-medium">
                        <span>Effective Revenue</span>
                        <span>{formatCurrency(selectedProject.effectiveRevenue)}</span>
                      </div>
                    </>
                  )}
                  {(() => {
                    const proc = selectedProject.paymentProcessor;
                    const label =
                      proc === "DIVINITYCOIN" ? "Divinity Payments Partner Fee (3%)"
                      : proc === "WHOP" ? "Whop Processing Fee (3.5% + $0.37/txn)"
                      : proc === "PAYPAL" ? "PayPal Processing Fee (3.49%)"
                      : "Processor Fee";
                    const perTxnRate =
                      proc === "DIVINITYCOIN" ? 0.30
                      : proc === "PAYPAL" ? 0.49
                      : 0;
                    return (
                      <>
                        <div className="flex justify-between text-muted-foreground">
                          <span>{label}</span>
                          <span className="text-red-500">-{formatCurrency(selectedProject.processorFee)}</span>
                        </div>
                        {perTxnRate > 0 && (
                          <div className="flex justify-between text-muted-foreground">
                            <span>Per-Transaction Fee ({selectedProject.backerCount} × ${perTxnRate.toFixed(2)})</span>
                            <span className="text-red-500">-{formatCurrency(selectedProject.perTransactionFee)}</span>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  <div className="flex justify-between text-muted-foreground">
                    <span>Grant Administration Fee (3%)</span>
                    <span className="text-red-500">-{formatCurrency(selectedProject.platformFee)}</span>
                  </div>
                  {selectedProject.isInternational && (
                    <>
                      <div className="flex justify-between text-muted-foreground">
                        <span>International Wire Fee ({selectedProject.bankCountry})</span>
                        <span className="text-red-500">-{formatCurrency(selectedProject.wireFee)}</span>
                      </div>
                      <div className="flex justify-between text-muted-foreground">
                        <span>Currency Conversion Fee (1.5%)</span>
                        <span className="text-red-500">-{formatCurrency(selectedProject.currencyConversionFee)}</span>
                      </div>
                    </>
                  )}
                  <div className="border-t pt-2 flex justify-between font-bold">
                    <span>Amount Owed to Creator</span>
                    <span>{formatCurrency(selectedProject.amountOwed)}</span>
                  </div>
                  <div className="flex justify-between text-emerald-600">
                    <span>Already Settled</span>
                    <span>-{formatCurrency(selectedProject.amountSettled)}</span>
                  </div>
                  {!!selectedProject.recoveredCredit && selectedProject.recoveredCredit > 0 && (
                    <div className="flex justify-between text-emerald-600">
                      <span>{selectedProject.writtenOff ? "Recovered / written off" : "Recovered from creator's card"}</span>
                      <span>+{formatCurrency(selectedProject.recoveredCredit)}</span>
                    </div>
                  )}
                  <div className="border-t pt-2 flex justify-between font-bold text-lg">
                    <span>{selectedProject.remainingAmount < 0 ? "Creator Owes Back" : "Remaining"}</span>
                    <span className={
                      selectedProject.remainingAmount < 0 ? "text-red-600" :
                      selectedProject.remainingAmount > 0 ? "text-yellow-600" : "text-emerald-600"
                    }>
                      {selectedProject.remainingAmount < 0
                        ? `-${formatCurrency(Math.abs(selectedProject.remainingAmount))}`
                        : formatCurrency(selectedProject.remainingAmount)
                      }
                    </span>
                  </div>
                </div>
              </div>

              {/* Refund History */}
              {selectedProject.refunds.length > 0 && (
                <div>
                  <h4 className="font-medium mb-3 flex items-center gap-2">
                    <RotateCcw className="w-4 h-4 text-red-500" />
                    Refund History ({selectedProject.refunds.length})
                  </h4>
                  <div className="space-y-2">
                    {selectedProject.refunds.map((refund) => (
                      <div key={refund.id} className="flex items-center justify-between p-3 rounded-lg border border-red-100 bg-red-50/50">
                        <div className="flex items-center gap-3">
                          <div className="w-8 h-8 rounded-full flex items-center justify-center bg-red-100">
                            <RotateCcw className="w-4 h-4 text-red-600" />
                          </div>
                          <div>
                            <p className="text-sm font-medium">
                              {refund.type === "full" ? "Full Refund" : "Partial Refund"}: {formatCurrency(refund.amount)}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {refund.backerName || refund.backerEmail || "Unknown backer"}
                              {refund.reason && ` — ${refund.reason}`}
                            </p>
                          </div>
                        </div>
                        <div className="text-right">
                          <Badge variant="outline" className="text-red-600 border-red-300 text-xs">
                            {refund.type === "full" ? "Full" : "Partial"}
                          </Badge>
                          <p className="text-xs text-muted-foreground mt-1">
                            {format(new Date(refund.date), "MMM d, yyyy")}
                          </p>
                        </div>
                      </div>
                    ))}
                    <div className="pt-2 border-t border-red-200">
                      <div className="flex justify-between text-sm font-bold text-red-600">
                        <span>Total Refunded</span>
                        <span>{formatCurrency(selectedProject.totalRefunded)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Creator & Bank Info */}
              <div>
                <h4 className="font-medium mb-3">Creator Information</h4>
                <div className="flex items-center justify-between p-4 rounded-lg border">
                  <div className="flex items-center gap-4">
                    <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center">
                      <User className="w-6 h-6 text-muted-foreground" />
                    </div>
                    <div>
                      <p className="font-medium">{selectedProject.creator.name || "Unknown"}</p>
                      <p className="text-sm text-muted-foreground">{selectedProject.creator.email}</p>
                    </div>
                  </div>
                  {selectedProject.creator.bankAccount && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => onViewBankDetails(selectedProject.creator.bankAccount!.id)}
                    >
                      <Eye className="w-4 h-4 mr-2" />
                      View Bank Details
                    </Button>
                  )}
                </div>
              </div>

              {/* Bank Account Preview */}
              {selectedProject.creator.bankAccount && (
                <div>
                  <h4 className="font-medium mb-3">Bank Account</h4>
                  <div className="p-4 rounded-lg border">
                    <div className="flex items-center gap-3">
                      <Building className="w-5 h-5 text-muted-foreground" />
                      <div>
                        <p className="font-medium">{selectedProject.creator.bankAccount.bankName || "Bank Account"}</p>
                        <p className="text-sm text-muted-foreground">
                          {selectedProject.creator.bankAccount.accountType} ending in ****{selectedProject.creator.bankAccount.accountLastFour}
                        </p>
                      </div>
                      {selectedProject.creator.bankAccount.isVerified ? (
                        <Badge className="ml-auto bg-emerald-100 text-emerald-700">
                          <CheckCircle className="w-3 h-3 mr-1" />
                          Verified
                        </Badge>
                      ) : (
                        <Badge className="ml-auto bg-yellow-100 text-yellow-700">
                          <Clock className="w-3 h-3 mr-1" />
                          Unverified
                        </Badge>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Chargeback Protection Card — the recoup target when the
                  balance goes negative (refunds/chargebacks after payout). */}
              <div>
                <h4 className="font-medium mb-3">Chargeback Protection Card</h4>
                {selectedProject.chargebackCard ? (
                  <div className="p-4 rounded-lg border">
                    <div className="flex items-center gap-3">
                      <CreditCard className="w-5 h-5 text-muted-foreground" />
                      <div>
                        <p className="font-medium">
                          {selectedProject.chargebackCard.cardBrand || "Card"} ending in ****{selectedProject.chargebackCard.cardLastFour}
                        </p>
                        <p className="text-sm text-muted-foreground">
                          Expires {String(selectedProject.chargebackCard.expMonth).padStart(2, "0")}/{selectedProject.chargebackCard.expYear}
                          {" · "}
                          {selectedProject.chargebackCard.source === "project"
                            ? "Saved for this project"
                            : "Account-wide card"}
                        </p>
                      </div>
                      <div className="ml-auto flex flex-col items-end gap-1">
                        {selectedProject.chargebackCard.expired ? (
                          <Badge className="bg-red-100 text-red-700">
                            <AlertTriangle className="w-3 h-3 mr-1" />
                            Expired
                          </Badge>
                        ) : (
                          <Badge className="bg-emerald-100 text-emerald-700">
                            <CheckCircle className="w-3 h-3 mr-1" />
                            Active
                          </Badge>
                        )}
                        {selectedProject.chargebackCard.vaultTokenized ? (
                          <Badge variant="outline" className="text-emerald-700 border-emerald-300">
                            Divinity vault — auto-chargeable
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-red-700 border-red-300">
                            {selectedProject.chargebackCard.processor === "paymentcloud"
                              ? "PaymentCloud vault (dead) — re-entry required"
                              : "Legacy card — re-entry required"}
                          </Badge>
                        )}
                      </div>
                    </div>
                    {selectedProject.remainingAmount < 0 && selectedProject.chargebackCard.expired && (
                      <p className="mt-3 text-xs text-red-600">
                        This card is expired — a recoup charge for the amount owed back will decline.
                        Ask the creator to update their chargeback card.
                      </p>
                    )}

                    {!selectedProject.chargebackCard.vaultTokenized && (
                      <p className="mt-3 text-xs text-red-600">
                        This card can&apos;t be charged automatically. The creator sees a red banner on their
                        dashboard asking them to re-enter it through the Divinity Payments secure form; any open
                        recoup below is collected the moment they do.
                      </p>
                    )}

                    {selectedProject.chargebackCard.source === "project" && !selectedProject.chargebackCard.vaultTokenized ? (
                      <div className="mt-3">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleRevealCard(selectedProject.id)}
                          disabled={isRevealing}
                        >
                          {isRevealing
                            ? "Decrypting..."
                            : revealedForProject === selectedProject.id
                              ? "Hide card details"
                              : "View card details"}
                        </Button>
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          Views are audit-logged.
                        </p>
                      </div>
                    ) : (
                      <p className="mt-3 text-xs text-muted-foreground">
                        Account-wide card — the number is held in the PaymentCloud Customer Vault
                        (never stored here). Charge it from PaymentCloud using the vault record.
                      </p>
                    )}

                    {revealedForProject === selectedProject.id && revealedCard && (
                      revealedCard.vaultOnly ? (
                        <div className="mt-3 rounded-lg border bg-muted/40 p-3 text-sm space-y-1">
                          <p className="font-medium">Stored in the PaymentCloud Customer Vault</p>
                          <p className="text-muted-foreground">
                            The full number never touches our database for vaulted cards — charge it
                            through PaymentCloud{revealedCard.vaultId ? <> (vault ID <span className="font-mono">{revealedCard.vaultId}</span>)</> : null}.
                          </p>
                        </div>
                      ) : (
                        <div className="mt-3 rounded-lg border bg-muted/40 p-3 text-sm space-y-1.5">
                          <p className="font-mono text-base tracking-wide">
                            {formatCardNumber(revealedCard.cardNumber)}
                          </p>
                          <p>
                            <span className="text-muted-foreground">Exp:</span>{" "}
                            {String(revealedCard.expMonth).padStart(2, "0")}/{revealedCard.expYear}
                            {revealedCard.cvc && (
                              <>
                                {" · "}
                                <span className="text-muted-foreground">CVC:</span> {revealedCard.cvc}
                              </>
                            )}
                          </p>
                          {revealedCard.billingName && (
                            <div className="pt-1 text-muted-foreground">
                              <p className="text-foreground">{revealedCard.billingName}</p>
                              {revealedCard.billingLine1 && <p>{revealedCard.billingLine1}</p>}
                              {revealedCard.billingLine2 && <p>{revealedCard.billingLine2}</p>}
                              <p>
                                {[revealedCard.billingCity, revealedCard.billingState, revealedCard.billingZip]
                                  .filter(Boolean)
                                  .join(", ")}
                              </p>
                              {revealedCard.billingCountry && <p>{revealedCard.billingCountry}</p>}
                            </div>
                          )}
                        </div>
                      )
                    )}
                  </div>
                ) : (
                  <Alert
                    variant={selectedProject.remainingAmount < 0 ? "destructive" : "default"}
                  >
                    <AlertCircle className="h-4 w-4" />
                    <AlertTitle>No chargeback card on file</AlertTitle>
                    <AlertDescription>
                      {selectedProject.remainingAmount < 0
                        ? "This creator owes money back and there is no card to recoup against. Recovery will have to be manual."
                        : "There is no card to charge if refunds or chargebacks push this project's balance negative after payout."}
                    </AlertDescription>
                  </Alert>
                )}
              </div>

              {/* Chargeback recoups — every dispute on this campaign and what
                  happened when we charged the creator's card for it. */}
              <div>
                <h4 className="font-medium mb-3">Chargeback Recoups</h4>
                {selectedProject.recoupHoldback ? (
                  <p className="text-xs text-red-600 mb-2">
                    {formatCurrency(selectedProject.recoupHoldback)} is queued against the creator&apos;s card and not yet collected.
                  </p>
                ) : null}
                <RecoupPanel
                  projectId={selectedProject.id}
                  formatCurrency={formatCurrency}
                  canCharge={!!selectedProject.chargebackCard?.vaultTokenized}
                />
              </div>

              {/* Refunds the creator issued after close, each paid for by a
                  charge to their protection card. Completed rows are what
                  keep the balance level after those refunds. */}
              {(selectedProject.creatorFundedRefunds?.length ?? 0) > 0 && (
                <div>
                  <h4 className="font-medium mb-3">Refunds Funded by Creator&apos;s Card</h4>
                  <CreatorFundedRefundsPanel
                    refunds={selectedProject.creatorFundedRefunds ?? []}
                    formatCurrency={formatCurrency}
                    onChanged={onRecovered}
                  />
                </div>
              )}

              {/* Settlement History */}
              {selectedProject.settlements.length > 0 && (
                <div>
                  <h4 className="font-medium mb-3">Settlement History</h4>
                  <div className="space-y-2">
                    {selectedProject.settlements.map((settlement) => (
                      <div key={settlement.id} className="flex items-center justify-between p-3 rounded-lg border">
                        <div className="flex items-center gap-3">
                          <div className={`w-8 h-8 rounded-full flex items-center justify-center ${
                            settlement.status === "COMPLETED" ? "bg-emerald-100" :
                            settlement.status === "PROCESSING" ? "bg-blue-100" :
                            settlement.status === "FAILED" ? "bg-red-100" : "bg-yellow-100"
                          }`}>
                            {settlement.status === "COMPLETED" ? (
                              <CheckCircle className="w-4 h-4 text-emerald-600" />
                            ) : settlement.status === "PROCESSING" ? (
                              <Loader2 className="w-4 h-4 text-blue-600 animate-spin" />
                            ) : settlement.status === "FAILED" ? (
                              <XCircle className="w-4 h-4 text-red-600" />
                            ) : (
                              <Clock className="w-4 h-4 text-yellow-600" />
                            )}
                          </div>
                          <div>
                            <p className="font-medium">{formatCurrency(settlement.amount)}</p>
                            <p className="text-xs text-muted-foreground">
                              {settlement.completedAt
                                ? `Completed ${format(new Date(settlement.completedAt), "MMM d, yyyy")}`
                                : settlement.processedAt
                                ? `Processing since ${format(new Date(settlement.processedAt), "MMM d, yyyy")}`
                                : "Pending"
                              }
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          {!["COMPLETED", "CANCELLED"].includes(settlement.status) && (
                            <>
                              {settlement.status !== "PROCESSING" && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={settlementBusy === settlement.id}
                                  onClick={() => updateSettlement(settlement.id, "PROCESS")}
                                  title="The wire has been sent and is on its way"
                                >
                                  Mark wire sent
                                </Button>
                              )}
                              <Button
                                size="sm"
                                className="bg-emerald-600 hover:bg-emerald-700"
                                disabled={settlementBusy === settlement.id}
                                onClick={() => updateSettlement(settlement.id, "COMPLETE")}
                                title="The money has landed with the creator"
                              >
                                {settlementBusy === settlement.id ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                                Mark completed
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-red-700"
                                disabled={settlementBusy === settlement.id}
                                onClick={() => {
                                  const reason = window.prompt("Why did this settlement fail? (shown in the record)");
                                  if (reason && reason.trim()) updateSettlement(settlement.id, "FAIL", reason.trim());
                                }}
                              >
                                Mark failed
                              </Button>
                            </>
                          )}
                          <Badge variant="outline">
                            {settlement.status}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <DialogFooter className="mt-6">
              {selectedProject.hasBank && selectedProject.remainingAmount > 0 && (
                <div className="flex flex-col items-end gap-1.5">
                  <Button
                    onClick={() => onCreateSettlement(Number(selectedProject.remainingAmount).toFixed(2))}
                    className="bg-teal-600 hover:bg-teal-700"
                    disabled={!selectedProject.grantAgreement?.signed}
                  >
                    <DollarSign className="w-4 h-4 mr-2" />
                    Create Settlement
                  </Button>
                  {!selectedProject.grantAgreement?.signed && (
                    <p className="text-xs text-muted-foreground">
                      Blocked until the creator signs the Grant Agreement.
                    </p>
                  )}
                </div>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

