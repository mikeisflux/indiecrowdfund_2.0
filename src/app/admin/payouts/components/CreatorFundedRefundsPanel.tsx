"use client";

import { useState } from "react";
import { format } from "date-fns";
import { AlertTriangle, CheckCircle, Clock, CreditCard, Loader2, RotateCcw, Ban } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/fetch-utils";
import type { CreatorFundedRefundEntry } from "./types";

const STATUS: Record<CreatorFundedRefundEntry["status"], { label: string; className: string; icon: typeof Clock }> = {
  AWAITING_CARD: { label: "Card declined — creator must retry", className: "bg-amber-100 text-amber-700", icon: AlertTriangle },
  CHARGED: { label: "Card charged — refunding", className: "bg-blue-100 text-blue-700", icon: Clock },
  COMPLETED: { label: "Refunded · card charged", className: "bg-emerald-100 text-emerald-700", icon: CheckCircle },
  CHARGE_REVERSED: { label: "Refund refused — charge reversed", className: "bg-muted text-muted-foreground", icon: RotateCcw },
  NEEDS_REVIEW: { label: "Needs review", className: "bg-red-100 text-red-700", icon: AlertTriangle },
  CANCELLED: { label: "Cancelled", className: "bg-muted text-muted-foreground", icon: Ban },
};

/**
 * Refunds a creator issued after the campaign closed, each funded by a
 * charge to their protection card. Shown next to the payout math because
 * the COMPLETED rows' balanceCredit is what keeps the balance level after
 * those refunds; NEEDS_REVIEW rows are resolved here once an admin has
 * looked at the processor.
 */
export function CreatorFundedRefundsPanel({
  refunds,
  formatCurrency,
  onChanged,
}: {
  refunds: CreatorFundedRefundEntry[];
  formatCurrency: (amount: number) => string;
  onChanged?: () => void;
}) {
  const [resolving, setResolving] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  if (refunds.length === 0) {
    return <p className="text-sm text-muted-foreground">No refunds funded from the creator&apos;s card.</p>;
  }

  const resolve = async (id: string, refunded: boolean) => {
    if (!note.trim()) {
      toast.error("Say what the processor showed — the note is kept on the record");
      return;
    }
    setBusy(id);
    try {
      const res = await apiFetch("/api/admin/creator-funded-refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recordId: id, refunded, note: note.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not resolve");
      toast.success(refunded ? "Recorded as refunded; ledger updated" : "Closed as not refunded");
      setResolving(null);
      setNote("");
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not resolve");
    } finally {
      setBusy(null);
    }
  };

  const complete = async (id: string, remaining: number) => {
    if (!confirm(`Send the remaining ${formatCurrency(remaining)} to the backer through DivinityCoin now?`)) return;
    setBusy(id);
    try {
      const res = await apiFetch("/api/admin/creator-funded-refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recordId: id, action: "complete" }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not complete the refund");
      toast.success(`Sent ${formatCurrency(data.sent ?? remaining)}; refund complete and ledger updated`);
      onChanged?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not complete the refund");
    } finally {
      setBusy(null);
    }
  };

  const credited = refunds.filter((r) => r.status === "COMPLETED").reduce((s, r) => s + r.balanceCredit, 0);
  const retained = refunds.filter((r) => r.status === "COMPLETED").reduce((s, r) => s + r.feesRetained, 0);

  return (
    <div className="space-y-2">
      {refunds.map((r) => {
        const badge = STATUS[r.status];
        const Icon = badge.icon;
        return (
          <div key={r.id} className="rounded-lg border p-3 text-sm space-y-2">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-medium">
                  {r.backerNumber ? `Backer #${r.backerNumber}` : "Backer"}
                  {r.backerName ? ` · ${r.backerName}` : ""}
                  {" · "}
                  {r.isPartial ? "partial " : ""}refund {formatCurrency(r.amount)}
                </p>
                <p className="text-xs text-muted-foreground">
                  via {r.processor}
                  {r.cardLabel ? (
                    <>
                      {" · "}
                      <CreditCard className="inline h-3 w-3 -mt-0.5" /> {r.cardLabel}
                    </>
                  ) : null}
                  {" · "}opened {format(new Date(r.createdAt), "MMM d, yyyy")}
                  {r.reason ? ` · ${r.reason}` : ""}
                </p>
                {r.status === "COMPLETED" && (
                  <p className="text-xs text-emerald-700">
                    Charged {formatCurrency(r.amount)}
                    {r.divinityCoinPaymentId ? ` (${r.divinityCoinPaymentId})` : ""}
                    {" · "}credited {formatCurrency(r.balanceCredit)} to the balance
                    {r.feesRetained > 0 ? ` · ${formatCurrency(r.feesRetained)} fees retained` : ""}
                    {r.completedAt ? ` · ${format(new Date(r.completedAt), "MMM d, yyyy h:mm a")}` : ""}
                  </p>
                )}
                {(r.chargeError || r.refundError) && r.status !== "COMPLETED" && (
                  <p className="text-xs text-red-600">
                    {r.chargeError ? `Card: ${r.chargeError}` : ""}
                    {r.chargeError && r.refundError ? " · " : ""}
                    {r.refundError ? `Refund: ${r.refundError}` : ""}
                  </p>
                )}
                {r.status === "NEEDS_REVIEW" && (
                  <p className="text-xs text-muted-foreground">
                    Card charged {formatCurrency(r.amount)}
                    {r.divinityCoinPaymentId ? ` (${r.divinityCoinPaymentId})` : ""}
                    {" · "}sent to backer so far: {formatCurrency(r.sentToBacker)}
                    {r.amount - r.sentToBacker > 0.005 ? ` · still owed: ${formatCurrency(r.amount - r.sentToBacker)}` : ""}
                  </p>
                )}
                {r.status === "NEEDS_REVIEW" && (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    {r.processor === "DIVINITYCOIN" && r.amount - r.sentToBacker > 0.005 && resolving !== r.id && (
                      <Button size="sm" disabled={busy === r.id} onClick={() => complete(r.id, r.amount - r.sentToBacker)}>
                        {busy === r.id ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                        Send remaining {formatCurrency(r.amount - r.sentToBacker)} to backer
                      </Button>
                    )}
                    {resolving === r.id ? (
                      <>
                        <Input
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                          placeholder="What did the processor show? (required)"
                          className="h-8 w-72"
                          maxLength={300}
                        />
                        <Button size="sm" disabled={busy === r.id} onClick={() => resolve(r.id, true)}>
                          {busy === r.id ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : null}
                          Backer was refunded
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy === r.id} onClick={() => resolve(r.id, false)}>
                          Not refunded
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setResolving(null)}>
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => setResolving(r.id)}>
                        Resolve after checking {r.processor}
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <Badge className={badge.className}>
                <Icon className="w-3 h-3 mr-1" />
                {badge.label}
              </Badge>
            </div>
          </div>
        );
      })}
      {credited > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {formatCurrency(credited)} from these refunds is credited into the balance above
          {retained > 0 ? `; ${formatCurrency(retained)} in fees on the refunded revenue stayed with the platform/processor.` : "."}
        </p>
      )}
    </div>
  );
}
