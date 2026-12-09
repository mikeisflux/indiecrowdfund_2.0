"use client";

import { apiFetch } from "@/lib/fetch-utils";
import { useState, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import {
  DollarSign,
  AlertTriangle,
  Loader2,
  Wallet,
  CreditCard,
  ShieldAlert,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
import { ChargebackCardSection } from "@/components/project/builder/payment-sections/chargeback-card-section";
import type { ChargebackCardStatus } from "@/components/project/builder/payment-sections/types";

interface RefundDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pledgeId: string;
  /** Needed for the inline card form when the campaign has closed. */
  projectId?: string | null;
  backerName: string;
  backerEmail: string;
  totalPaid: number;
  paymentProcessor?: string;
  suggestedAmount?: number;
  suggestedReason?: string;
  onRefundComplete?: () => void;
}

// Mirrors RefundFunding in src/lib/payments/creator-funded-refund.ts.
interface RefundFunding {
  closed: boolean;
  cardChargeWaived: boolean;
  card: {
    brand: string | null;
    lastFour: string;
    expMonth: number;
    expYear: number;
    vaulted: boolean;
    expired: boolean;
  } | null;
  canFund: boolean;
  minAmount: number;
  pending: {
    id: string;
    status: string;
    amount: number;
    isPartial: boolean;
    reason: string;
    chargeError: string | null;
    refundError: string | null;
    chargeAttempts: number;
    createdAt: string;
  } | null;
  alreadyRefunded: number;
}

const refundReasons = [
  { id: "request", label: "Backer requested refund" },
  { id: "unable_fulfill", label: "Unable to fulfill order" },
  { id: "duplicate", label: "Duplicate payment" },
  { id: "overcharge", label: "Overcharged" },
  { id: "shipping_issue", label: "Shipping issue" },
  { id: "quality_issue", label: "Quality issue" },
  { id: "other", label: "Other" },
];

const PROCESSOR_LABEL: Record<string, string> = {
  DIVINITYCOIN: "Divinity Payments",
  WHOP: "Whop",
  PAYPAL: "PayPal",
  PAYPAL_CONNECT: "PayPal",
  STRIPE: "Stripe",
  NMI: "Card",
};

export function RefundDialog({
  open,
  onOpenChange,
  pledgeId,
  projectId,
  backerName,
  backerEmail,
  totalPaid,
  paymentProcessor = "STRIPE",
  suggestedAmount,
  suggestedReason,
  onRefundComplete,
}: RefundDialogProps) {
  const hasSuggestion = suggestedAmount != null && suggestedAmount > 0 && suggestedAmount < totalPaid;
  const [refundType, setRefundType] = useState<"full" | "partial">(hasSuggestion ? "partial" : "full");
  const [amount, setAmount] = useState(hasSuggestion ? suggestedAmount.toFixed(2) : totalPaid.toString());
  const [reason, setReason] = useState(suggestedReason || "");
  const [notes, setNotes] = useState("");
  const [notifyBacker, setNotifyBacker] = useState(true);
  const [isProcessing, setIsProcessing] = useState(false);

  // Closed-campaign funding: who pays, which card, and whether an earlier
  // attempt is waiting on a card update.
  const [funding, setFunding] = useState<RefundFunding | null>(null);
  const [fundingLoading, setFundingLoading] = useState(false);
  const [ackCharge, setAckCharge] = useState(false);
  const [declineMessage, setDeclineMessage] = useState<string | null>(null);
  const [showCardForm, setShowCardForm] = useState(false);
  const [cardStatus, setCardStatus] = useState<ChargebackCardStatus>({
    saved: false,
    loading: false,
    vaulted: false,
    lastFour: null,
    brand: null,
    expMonth: null,
    expYear: null,
  });

  const loadFunding = useCallback(async () => {
    setFundingLoading(true);
    try {
      const res = await fetch(`/api/creator/pledges/${pledgeId}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const f: RefundFunding | undefined = data?.pledge?.refundFunding;
      if (!f) return;
      setFunding(f);
      if (f.card) {
        setCardStatus({
          saved: true,
          loading: false,
          vaulted: f.card.vaulted && !f.card.expired,
          lastFour: f.card.lastFour,
          brand: f.card.brand,
          expMonth: f.card.expMonth,
          expYear: f.card.expYear,
        });
      }
      // No chargeable card: the form is the only way forward, so open it.
      if (f.closed && !f.cardChargeWaived && !(f.card?.vaulted && !f.card.expired)) setShowCardForm(true);
    } finally {
      setFundingLoading(false);
    }
  }, [pledgeId]);

  // Reset state when dialog opens with new suggestion
  useEffect(() => {
    if (open) {
      const suggestion = suggestedAmount != null && suggestedAmount > 0 && suggestedAmount < totalPaid;
      setRefundType(suggestion ? "partial" : "full");
      setAmount(suggestion ? suggestedAmount.toFixed(2) : totalPaid.toString());
      setReason(suggestedReason || "");
      setNotes("");
      setAckCharge(false);
      setDeclineMessage(null);
      setShowCardForm(false);
      setFunding(null);
      loadFunding();
    }
  }, [open, suggestedAmount, suggestedReason, totalPaid, loadFunding]);

  // The creator saved a card through the inline form: re-ask the server
  // what it now knows and close the form.
  useEffect(() => {
    if (cardStatus.vaulted && showCardForm) {
      setShowCardForm(false);
      loadFunding();
    }
  }, [cardStatus.vaulted, showCardForm, loadFunding]);

  const closed = !!funding?.closed;
  const waived = !!funding?.cardChargeWaived;
  const pending = funding?.pending ?? null;
  const retryMode = closed && pending?.status === "AWAITING_CARD";
  const blockedByReview = closed && (pending?.status === "CHARGED" || pending?.status === "NEEDS_REVIEW");
  const cardChargeable = !!funding?.card?.vaulted && !funding.card.expired;
  const alreadyRefunded = funding?.alreadyRefunded ?? 0;
  const remaining = Math.max(0, Math.round((totalPaid - alreadyRefunded) * 100) / 100);

  const refundAmount = retryMode
    ? pending!.amount
    : refundType === "full"
      ? remaining
      : parseFloat(amount) || 0;
  const processorLabel = PROCESSOR_LABEL[paymentProcessor] ?? paymentProcessor;
  const cardLabel = funding?.card ? `${funding.card.brand ?? "Card"} •••• ${funding.card.lastFour}` : null;

  const canSubmit = (() => {
    if (isProcessing || fundingLoading) return false;
    if (!closed) return !!reason;
    if (blockedByReview) return false;
    if (waived) return retryMode || !!reason;
    if (!cardChargeable) return false;
    if (!ackCharge) return false;
    return retryMode || !!reason;
  })();

  const handleFailure = (data: { error?: string; code?: string; refundRecordId?: string | null }) => {
    if (data.code === "CARD_DECLINED" || data.code === "CARD_REQUIRED") {
      setDeclineMessage(data.error || "Your card was declined.");
      setShowCardForm(true);
      loadFunding();
      return;
    }
    throw new Error(data.error || "Failed to process refund");
  };

  const handleRefund = async () => {
    if (!retryMode) {
      if (refundAmount <= 0) {
        toast.error("Please enter a valid refund amount");
        return;
      }
      if (refundAmount > remaining + 0.005) {
        toast.error(
          alreadyRefunded > 0
            ? `Only $${remaining.toFixed(2)} of this pledge is left to refund`
            : "Refund amount cannot exceed total paid"
        );
        return;
      }
      if (closed && !waived && refundAmount < (funding?.minAmount ?? 0.5)) {
        toast.error(`Refunds funded from your card must be at least $${(funding?.minAmount ?? 0.5).toFixed(2)}`);
        return;
      }
      if (!reason) {
        toast.error("Please select a reason for the refund");
        return;
      }
    }

    setIsProcessing(true);
    setDeclineMessage(null);
    try {
      const isPartial = refundType === "partial";
      const body = retryMode
        ? { action: "retry_refund", refundRecordId: pending!.id }
        : {
            action: "refund",
            amount: isPartial ? refundAmount : undefined, // Only send amount for partial refunds
            reason: `${reason}${notes ? `: ${notes}` : ""}`,
            notifyBacker,
            acknowledgeCardCharge: closed ? ackCharge || waived : undefined,
          };
      const res = await apiFetch(`/api/creator/pledges/${pledgeId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data = await res.json();

      if (!res.ok) {
        handleFailure(data);
        return;
      }

      toast.success(
        data.fundedByCard
          ? `$${refundAmount.toFixed(2)} charged to your protection card and refunded to the backer`
          : `$${refundAmount.toFixed(2)} refunded to backer's original payment method`
      );

      onRefundComplete?.();
      onOpenChange(false);
    } catch (error) {
      console.error("Refund error:", error);
      toast.error(error instanceof Error ? error.message : "Failed to process refund");
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <DollarSign className="h-5 w-5 text-orange-500" />
            {retryMode ? "Retry Refund" : "Issue Refund"}
          </DialogTitle>
          <DialogDescription>
            Process a refund for {backerName}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {/* Backer Info */}
          <div className="rounded-lg bg-muted/50 p-3 text-sm">
            <p className="font-medium">{backerName}</p>
            <p className="text-muted-foreground">{backerEmail}</p>
            <div className="flex items-center justify-between mt-2">
              <span>
                Total Paid: <span className="font-medium">${totalPaid.toFixed(2)}</span>
                {alreadyRefunded > 0 && (
                  <span className="text-muted-foreground"> · ${alreadyRefunded.toFixed(2)} already refunded</span>
                )}
              </span>
              <Badge variant="outline" className="flex items-center gap-1">
                {paymentProcessor === "DIVINITYCOIN" ? <Wallet className="h-3 w-3" /> : <CreditCard className="h-3 w-3" />}
                {processorLabel}
              </Badge>
            </div>
          </div>

          {fundingLoading && !funding && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Checking how this refund will be funded…
            </div>
          )}

          {/* Closed campaign: the money comes from the creator's card. Said
              up front, before the button, and acknowledged explicitly. */}
          {closed && !waived && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:bg-amber-950/30 dark:border-amber-800 space-y-2">
              <div className="flex items-start gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-600 mt-0.5 shrink-0" />
                <div className="text-amber-900 dark:text-amber-100 space-y-1">
                  <p className="font-medium">This campaign has ended — the refund is charged to your chargeback protection card.</p>
                  <p>
                    Your campaign&apos;s funds were settled to you, so this refund no longer comes out of them. When you press the
                    button, <strong>${refundAmount > 0 ? refundAmount.toFixed(2) : "the refund amount"}</strong> is charged to your
                    protection card{cardLabel ? ` (${cardLabel})` : ""} first. Only after that charge succeeds is the backer refunded
                    through {processorLabel}. If the card is declined, nothing is refunded until you update the card and try again.
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-200">
                    Processing and platform fees on the refunded amount are not returned, as with any card refund. Your payout
                    balance is otherwise unchanged.
                  </p>
                </div>
              </div>
              {cardChargeable && !blockedByReview && (
                <div className="flex items-start gap-2 pt-1">
                  <Checkbox id="ack-charge" checked={ackCharge} onCheckedChange={(c) => setAckCharge(c === true)} className="mt-0.5" />
                  <Label htmlFor="ack-charge" className="text-sm cursor-pointer leading-snug">
                    I understand <strong>${refundAmount > 0 ? refundAmount.toFixed(2) : "0.00"}</strong> will be charged to my chargeback
                    protection card{cardLabel ? ` ${cardLabel}` : ""} before the backer is refunded.
                  </Label>
                </div>
              )}
            </div>
          )}

          {closed && waived && (
            <div className="rounded-lg border bg-muted/50 p-3 text-sm text-muted-foreground">
              This campaign has ended. As a platform-owned campaign, the refund goes straight to the backer with no card charge.
            </div>
          )}

          {/* Earlier attempt declined, or the card itself is the blocker. */}
          {closed && !waived && (declineMessage || retryMode || !cardChargeable) && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm dark:bg-red-950/30 dark:border-red-800">
              <div className="flex items-start gap-2 text-red-800 dark:text-red-200">
                <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                <div className="space-y-1">
                  {declineMessage ? (
                    <p>{declineMessage}</p>
                  ) : retryMode ? (
                    <p>
                      Your earlier refund of <strong>${pending!.amount.toFixed(2)}</strong> was not sent: the charge to your card failed
                      {pending!.chargeError ? ` (${pending!.chargeError.replace(/_/g, " ")})` : ""}. Nothing has been refunded. Update
                      your card below if needed, then press Retry.
                    </p>
                  ) : !funding?.card ? (
                    <p>No chargeback protection card is on file for this campaign. Add one below to fund the refund.</p>
                  ) : funding.card.expired ? (
                    <p>Your protection card {cardLabel} has expired. Enter a current card below to fund the refund.</p>
                  ) : (
                    <p>Your protection card {cardLabel} needs to be re-entered through the secure form before it can be charged.</p>
                  )}
                  {!showCardForm && (
                    <Button variant="outline" size="sm" className="mt-1" onClick={() => setShowCardForm(true)}>
                      <CreditCard className="h-3.5 w-3.5 mr-1" /> Update card
                    </Button>
                  )}
                </div>
              </div>
            </div>
          )}

          {closed && !waived && showCardForm && projectId && (
            <ChargebackCardSection
              projectId={projectId}
              chargebackCardStatus={cardStatus}
              setChargebackCardStatus={setCardStatus}
            />
          )}
          {closed && !waived && showCardForm && !projectId && (
            <p className="text-sm text-red-600">Open this backer from the campaign&apos;s IndieKit to update the card.</p>
          )}

          {blockedByReview && (
            <div className="rounded-lg border bg-muted/50 p-3 text-sm text-muted-foreground">
              {pending!.status === "CHARGED"
                ? "A refund of this pledge is being sent right now. Give it a minute and reopen this dialog."
                : "An earlier refund of this pledge needs a look from IndieCrowdfund support before more money can move. Support has been alerted."}
            </div>
          )}

          {!retryMode && !blockedByReview && (
            <>
              {/* Refund Type */}
              <div className="space-y-3">
                <Label>Refund Type</Label>
                <RadioGroup value={refundType} onValueChange={(v) => setRefundType(v as "full" | "partial")}>
                  <div className="flex items-center space-x-2">
                    <RadioGroupItem value="full" id="full" />
                    <Label htmlFor="full" className="cursor-pointer">
                      {alreadyRefunded > 0 ? "Refund the rest" : "Full Refund"} (${remaining.toFixed(2)})
                    </Label>
                  </div>
                  <div className="flex items-center space-x-2">
                    <RadioGroupItem value="partial" id="partial" />
                    <Label htmlFor="partial" className="cursor-pointer">
                      Partial Refund
                    </Label>
                  </div>
                </RadioGroup>
              </div>

              {/* Amount (for partial) */}
              {refundType === "partial" && (
                <div className="space-y-2">
                  <Label>Refund Amount</Label>
                  <div className="relative">
                    <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      max={remaining}
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      className="pl-9"
                    />
                  </div>
                  {hasSuggestion && (
                    <p className="text-xs text-blue-600">
                      Suggested refund based on order edit: ${suggestedAmount?.toFixed(2)}
                    </p>
                  )}
                </div>
              )}

              {/* Reason */}
              <div className="space-y-2">
                <Label>Reason for Refund</Label>
                <Select value={reason} onValueChange={setReason}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select a reason" />
                  </SelectTrigger>
                  <SelectContent>
                    {refundReasons.map((r) => (
                      <SelectItem key={r.id} value={r.id}>{r.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Notes */}
              <div className="space-y-2">
                <Label>Additional Notes (optional)</Label>
                <Textarea
                  placeholder="Add any additional details..."
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                />
              </div>

              {/* Options */}
              <div className="space-y-3 pt-2">
                <div className="flex items-center space-x-2">
                  <Checkbox
                    id="notify"
                    checked={notifyBacker}
                    onCheckedChange={(checked) => setNotifyBacker(checked as boolean)}
                  />
                  <Label htmlFor="notify" className="text-sm cursor-pointer">
                    Send refund notification email to backer
                  </Label>
                </div>
                {/* "Cancel order after refund" was removed: it was never
                    implemented server-side. A full refund already cancels
                    fulfillment (status REFUNDED); a partial refund keeps
                    the order alive by design. */}
              </div>
            </>
          )}

          {retryMode && (
            <p className="text-xs text-muted-foreground">
              Retrying sends the same ${pending!.amount.toFixed(2)} refund ({pending!.reason}). To refund a different amount instead,{" "}
              <button type="button" className="underline" onClick={() => setFunding((f) => (f ? { ...f, pending: null } : f))}>
                start a new refund
              </button>
              .
            </p>
          )}

          {/* Warning */}
          <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm dark:bg-amber-950/30 dark:border-amber-800">
            <AlertTriangle className="h-4 w-4 text-amber-600 mt-0.5" />
            <p className="text-amber-800 dark:text-amber-200">
              This action cannot be undone. The refund will be processed to the backer&apos;s original payment method.
            </p>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isProcessing}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={handleRefund}
            disabled={!canSubmit}
            title={closed && !waived && cardChargeable && !ackCharge ? "Confirm the card charge first" : undefined}
          >
            {isProcessing ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {closed && !waived ? "Charging card…" : "Processing..."}
              </>
            ) : retryMode ? (
              <>
                <RefreshCw className="h-4 w-4 mr-2" />
                Retry refund ${pending!.amount.toFixed(2)}
              </>
            ) : closed && !waived ? (
              <>
                <CreditCard className="h-4 w-4 mr-2" />
                Charge my card & refund ${refundAmount.toFixed(2)}
              </>
            ) : (
              <>
                <DollarSign className="h-4 w-4 mr-2" />
                Refund ${refundAmount.toFixed(2)}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
