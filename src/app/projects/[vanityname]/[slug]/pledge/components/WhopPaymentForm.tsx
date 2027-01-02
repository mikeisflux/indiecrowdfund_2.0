"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSession } from "@/components/providers/auth-provider";
import Link from "next/link";
import { useTheme } from "next-themes";
import { Loader2, AlertCircle } from "lucide-react";
import { loadWhop } from "@whop/elements";
import {
  WhopElements,
  Checkout,
  CheckoutElement,
  type CheckoutPaymentCompletion,
  type CheckoutSetupCompletion,
  type CheckoutWaitlistCompletion,
} from "@whop/elements-react";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/fetch-utils";
import { buildWhopReturnUrl } from "@/lib/payments/whop/return-url";

/**
 * The Whop card form, shown inside our own page.
 *
 * This is Whop Elements (`@whop/elements-react`). It replaced the older
 * `@whop/checkout` embed, whose address (whop.com/embedded/checkout/…)
 * Whop stopped serving: every checkout there answered "This checkout is
 * no longer available", for every backer. Do not go back to it.
 *
 * How it works:
 *  - Our server creates a Whop checkout configuration (`ch_…`) that holds
 *    the amount and the pledge id. That id is `sessionId` here.
 *  - The form collects the card and owns its own Pay button. Card details
 *    go straight to Whop and never reach this site.
 *  - When the checkout finishes, `onComplete` fires and we ask our server
 *    to confirm. The server reads the result from Whop itself; nothing
 *    the browser says is trusted. The Whop webhook does the same job, so
 *    a closed tab still completes the pledge.
 *  - If the bank needs an off-site step (3-D Secure), Whop brings the
 *    backer back to /checkout/whop/return, which confirms and forwards to
 *    `returnTo` with `?whop=success|pending|failed|canceled`.
 *
 * Whop builds the checkout from these values once, when the form mounts.
 * Changing a prop afterwards does not change the order: mount a new form
 * (a new `sessionId`) instead.
 */
interface WhopPaymentFormProps {
  /** The Whop checkout configuration id (`ch_…`) our server created. */
  sessionId: string;
  pledgeId: string;
  environment: "production" | "sandbox";
  agreedToTerms: boolean;
  isProcessing: boolean;
  setIsProcessing: (val: boolean) => void;
  onSuccess: () => void;
  onError: (message: string) => void;
  total: number;
  // Override the post-checkout confirm endpoint. Defaults to the
  // original-pledge confirm (/api/whop/confirm/[pledgeId]). Add-on,
  // balance and card-replacement flows pass their own.
  confirmUrl?: string;
  // The page (a path on this site) to land on after an off-site bank step.
  // Defaults to the page the form is on. Must not carry a `status`,
  // `payment` or `setup` parameter: Whop adds those.
  returnTo?: string;
  // All-or-Nothing below goal: the checkout saves the card and charges
  // nothing. The card is charged later, only if the campaign funds.
  saveCard?: boolean;
  // Wording override for the save-card note (used when a backer replaces
  // the card on an existing pledge instead of making a new one).
  saveCardNote?: string;
}

type Completion = CheckoutPaymentCompletion | CheckoutWaitlistCompletion | CheckoutSetupCompletion;

// How long the form keeps asking our server to confirm a finished checkout.
const CONFIRM_ATTEMPTS = 10;
const CONFIRM_RETRY_MS = 3000;

function reportCheckoutProblem(message: string, metadata: Record<string, unknown>) {
  // Sentinel is how we hear that Whop is refusing checkouts. Best effort.
  fetch("/api/error-report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: `Whop checkout form: ${message}`,
      url: typeof window !== "undefined" ? window.location.href : undefined,
      metadata: { source: "whop-payment-form", ...metadata },
    }),
  }).catch(() => {});
}

export function WhopPaymentForm({
  sessionId,
  pledgeId,
  environment,
  agreedToTerms,
  isProcessing,
  setIsProcessing,
  onSuccess,
  onError,
  total,
  confirmUrl,
  returnTo,
  saveCard = false,
  saveCardNote,
}: WhopPaymentFormProps) {
  const { data: session } = useSession();
  const { resolvedTheme } = useTheme();
  const [formError, setFormError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The Whop script is loaded in the browser only.
  const [whop, setWhop] = useState(() => (typeof window === "undefined" ? null : loadWhop()));

  const confirmPath = confirmUrl ?? `/api/whop/confirm/${pledgeId}`;

  // The newest callbacks, read when the checkout finishes. The handler
  // given to Whop stays the same function for the life of the form.
  const latest = useRef({ onSuccess, onError, setIsProcessing, confirmPath, saveCard });
  useEffect(() => {
    latest.current = { onSuccess, onError, setIsProcessing, confirmPath, saveCard };
  }, [onSuccess, onError, setIsProcessing, confirmPath, saveCard]);
  const confirming = useRef(false);

  // Set once Whop has finished a checkout that our server has not confirmed
  // yet. From then on the card form is never shown again for this checkout:
  // the backer has paid (or saved a card) and must not be asked twice.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const finishedBody = useRef<string | null>(null);

  const confirmFinished = useCallback(
    (result: string) => {
      if (confirming.current || finishedBody.current === null) return;
      confirming.current = true;
      const body = finishedBody.current;
      const h = latest.current;
      h.setIsProcessing(true);

      (async () => {
        // Whop has taken the payment (or saved the card) by the time this
        // runs. Our server reads that from Whop, which can lag by a few
        // seconds, so keep asking. Telling a backer who has just paid that
        // the payment failed makes them pay again.
        let lastStatus = 0;
        let lastError = "";
        for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt++) {
          try {
            const res = await apiFetch(h.confirmPath, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body,
            });
            if (res.ok) {
              setUnconfirmed(null);
              h.onSuccess();
              return;
            }
            lastStatus = res.status;
            lastError = ((await res.json().catch(() => ({}))) as { error?: string }).error || "";
            // Only "not reported yet" and server trouble change by asking again.
            if (res.status !== 409 && res.status !== 202 && res.status < 500) break;
          } catch {
            lastStatus = 0;
            lastError = "network error";
          }
          await new Promise((resolve) => setTimeout(resolve, CONFIRM_RETRY_MS));
        }
        reportCheckoutProblem(`finished at Whop but not confirmed by our server (${lastStatus || "no response"}: ${lastError})`, {
          checkoutId: sessionId,
          pledgeId,
          result,
        });
        const message = h.saveCard
          ? "Your card was submitted, but we could not confirm it yet. Do not enter it again. Your pledge will appear in your backer dashboard within a few minutes. If it does not, contact support."
          : "Your payment was submitted, but we could not confirm it yet. Do not pay again. Your pledge will appear in your backer dashboard within a few minutes. If it does not, contact support and you will not be charged twice.";
        setUnconfirmed(message);
        h.onError(message);
      })().finally(() => {
        confirming.current = false;
        h.setIsProcessing(false);
      });
    },
    [sessionId, pledgeId]
  );

  const handleComplete = useCallback(
    (payload: Completion) => {
      // When saving a card Whop hands back the setup id. The server checks
      // it belongs to the checkout it opened before using it.
      finishedBody.current = JSON.stringify(payload.result === "setup" ? { setupIntentId: payload.setupIntentId } : {});
      confirmFinished(payload.result);
    },
    [confirmFinished]
  );

  const handleElementError = useCallback(
    (e: { message: string; code?: string }) => {
      reportCheckoutProblem(e.message, { code: e.code, checkoutId: sessionId, pledgeId });
      setFormError(
        "The secure card form could not open this checkout. Please try again. If it keeps happening, contact support and your pledge will be sorted out."
      );
    },
    [sessionId, pledgeId]
  );

  const handleLoadError = useCallback(
    (error: Error) => {
      reportCheckoutProblem(`script failed to load: ${error.message}`, { checkoutId: sessionId, pledgeId });
      setFormError(
        "The secure card form could not load. If you use an ad or content blocker, allow cdn.whop.com for this site, then try again."
      );
    },
    [sessionId, pledgeId]
  );

  const retry = () => {
    setFormError(null);
    setWhop((current) => (current ? current.retry() : loadWhop()));
    setAttempt((n) => n + 1);
  };

  // Fixed for the life of the form: see the note at the top of the file.
  const returnUrl = useMemo(() => {
    if (typeof window === "undefined") return undefined;
    return buildWhopReturnUrl({
      origin: window.location.origin,
      confirmPath,
      next: returnTo ?? window.location.pathname,
    });
  }, [confirmPath, returnTo]);

  const appearance = useMemo(
    () => ({
      theme: {
        appearance: resolvedTheme === "dark" ? ("dark" as const) : ("light" as const),
        accentColor: "jade" as const,
      },
    }),
    [resolvedTheme]
  );

  if (!agreedToTerms) {
    return (
      <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        Please agree to the terms and conditions above to continue.
      </div>
    );
  }

  if (unconfirmed && !isProcessing) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/30 p-4 space-y-3">
        <div className="flex items-start gap-2 text-sm text-amber-900 dark:text-amber-200">
          <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
          <span>{unconfirmed}</span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => confirmFinished("recheck")}>
            Check again
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/dashboard/backer">Open my pledges</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (formError) {
    return (
      <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 space-y-3">
        <div className="flex items-start gap-2 text-destructive text-sm">
          <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
          <span>{formError}</span>
        </div>
        <Button variant="outline" size="sm" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  }

  const loading = (
    <div className="flex flex-col items-center gap-3 py-8">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      <p className="text-sm text-muted-foreground">Loading secure checkout...</p>
    </div>
  );

  return (
    <div className="space-y-4">
      {saveCard && (
        <p className="text-sm text-muted-foreground">
          {saveCardNote ??
            `You are not charged today. Your card is charged $${total.toFixed(2)} only if this campaign reaches its goal.`}
        </p>
      )}
      {isProcessing && (
        <div className="flex flex-col items-center gap-3 py-8">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground">
            {saveCard ? "Saving your card..." : "Confirming your payment..."}
          </p>
        </div>
      )}
      {/* Kept mounted while we confirm, so Whop can finish its own hand-off. */}
      <div className={isProcessing ? "hidden" : undefined}>
        <WhopElements
          key={attempt}
          elements={whop}
          environment={environment}
          appearance={appearance}
          // No advertising pixel on our pages.
          skipPixel
          onLoadError={handleLoadError}
        >
          <Checkout
            checkoutConfiguration={sessionId}
            returnUrl={returnUrl}
            onComplete={handleComplete}
            analytics={false}
          >
            <CheckoutElement
              buyerEmail={session?.user?.email ?? ""}
              onError={handleElementError}
              fallback={loading}
            />
          </Checkout>
        </WhopElements>
      </div>
      <p className="text-xs text-muted-foreground text-center">
        Secure checkout powered by Whop. Your card details go straight to Whop and are never stored on this site.
      </p>
    </div>
  );
}
