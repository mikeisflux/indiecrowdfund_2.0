"use client";

import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/fetch-utils";
import { WhopPaymentForm } from "@/app/projects/[vanityname]/[slug]/pledge/components/WhopPaymentForm";

/**
 * Replace the saved card on an All-or-Nothing pledge taken through Whop.
 *
 * Opens a Whop checkout that only saves a card. Nothing is charged here:
 * the new card is charged by the normal funding schedule (right away if
 * the campaign has already reached its goal). Card details are entered in
 * Whop's form and never reach this site.
 */
export function UpdateCardDialog({
  pledgeId,
  amount,
  campaignFunded,
  declineReason,
  open,
  onOpenChange,
  onComplete,
}: {
  pledgeId: string;
  amount: number;
  campaignFunded: boolean;
  declineReason: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onComplete: () => void;
}) {
  const [session, setSession] = useState<{ sessionId: string; environment: "production" | "sandbox" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) {
      setSession(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setSession(null);
    setError(null);
    apiFetch(`/api/pledges/${pledgeId}/whop-card`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "start" }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok || !data.sessionId) {
          setError(data.error || "Could not open the card form. Please try again.");
          return;
        }
        setSession({ sessionId: data.sessionId, environment: data.environment === "sandbox" ? "sandbox" : "production" });
      })
      .catch(() => {
        if (!cancelled) setError("Could not open the card form. Please try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [open, pledgeId, attempt]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Update your card</DialogTitle>
          <DialogDescription>
            {campaignFunded
              ? `This campaign has reached its goal, so your new card will be charged $${amount.toFixed(2)} shortly after you save it.`
              : `You are not charged today. Your new card is charged $${amount.toFixed(2)} only if this campaign reaches its goal.`}{" "}
            Your reward, add-ons, shipping address and backer number stay exactly as they are.
          </DialogDescription>
        </DialogHeader>

        {declineReason && (
          <p className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
            Your previous card was not accepted: {declineReason}
          </p>
        )}

        {error && (
          <div className="space-y-3">
            <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
            <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
              <RefreshCw className="h-4 w-4 mr-2" />
              Try again
            </Button>
          </div>
        )}

        {!error && !session && (
          <div className="flex flex-col items-center gap-3 py-8">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <p className="text-sm text-muted-foreground">Opening the card form...</p>
          </div>
        )}

        {!error && session && (
          <WhopPaymentForm
            sessionId={session.sessionId}
            key={session.sessionId}
            pledgeId={pledgeId}
            environment={session.environment}
            agreedToTerms
            isProcessing={isProcessing}
            setIsProcessing={setIsProcessing}
            onSuccess={onComplete}
            onError={setError}
            total={amount}
            confirmUrl={`/api/pledges/${pledgeId}/whop-card`}
            returnTo={`/dashboard/pledges/${pledgeId}?cardSaved=1`}
            saveCard
            saveCardNote={
              campaignFunded
                ? `Your new card will be charged $${amount.toFixed(2)} shortly after you save it.`
                : `You are not charged today. Your card is charged $${amount.toFixed(2)} only if this campaign reaches its goal.`
            }
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
