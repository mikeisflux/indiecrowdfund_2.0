"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import type { Stripe } from "@stripe/stripe-js";
import { ProjectData } from "../types";
import { WhopPaymentForm } from "./WhopPaymentForm";
import { DescriptorAcknowledgement } from "@/components/checkout/descriptor-acknowledgement";
import { VerificationHelp } from "@/components/auth/verification-help";
import { DCHostedCheckoutRedirect } from "./DCHostedCheckoutRedirect";

// Dynamically import the DC/Stripe wrapper so Stripe.js only loads when payment is initiated
const DCHostedCheckoutFrame = dynamic(() => import("./DCHostedCheckoutFrame"), {
  ssr: false,
  loading: () => (
    <div className="flex flex-col items-center justify-center py-8">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
      <p className="text-sm text-muted-foreground">Loading secure checkout...</p>
    </div>
  ),
});

const DCPaymentWrapper = dynamic(() => import("./DCPaymentWrapper"), {
  ssr: false,
  loading: () => (
    <div className="flex flex-col items-center justify-center py-8">
      <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
      <p className="text-sm text-muted-foreground">Loading payment form...</p>
    </div>
  ),
});

interface PaymentStepProps {
  project: ProjectData | null;
  isAddItemsMode: boolean;
  isModifyMode?: boolean;
  modifyChargeAmount?: number | null;
  paymentError: string | null;
  setPaymentError: (val: string | null) => void;
  setClientSecret: (val: string | null) => void;
  setIsProcessing: (val: boolean) => void;
  total: number;
  agreedToTerms: boolean;
  currentPledgeId: string | null;
  handlePaymentSuccess: () => void;
  handlePaymentError: (message: string) => void;
  isProcessing: boolean;
  clientSecret: string | null;
  dcStripePromise: Promise<Stripe | null> | null;
  projectPath: string;
  whopSessionId: string | null;
  whopEnvironment: "production" | "sandbox";
  whopSavesCard?: boolean;
  // Drives Stripe-based forms (DC) — "setup_intent" for AoN-unfunded
  // DC pledges that save the card now and defer the charge to the
  // success cron, "payment_intent" for KIA / already-funded AoN.
  intentType: "payment_intent" | "setup_intent";
  // DivinityCoin white-label hosted checkout (iframe). When both are
  // set, the inline Stripe Elements path is bypassed and DC's hosted
  // page is mounted in an iframe via DCHostedCheckoutFrame.
  dcCheckoutUrl: string | null;
  dcSessionId: string | null;
  // "redirect": don't embed; hand the browser to DC's page (mobile WebKit,
  // in-app browsers). DC returns it to the pledge page with ?session_id.
  dcCheckoutSurface?: "embed" | "redirect";
}

const isEmailVerificationError = (error: string | null) =>
  !!error && error.toLowerCase().includes("verify your email");

export function PaymentStep({
  project,
  isAddItemsMode,
  isModifyMode = false,
  modifyChargeAmount,
  paymentError,
  setPaymentError,
  setClientSecret,
  setIsProcessing,
  total,
  agreedToTerms: termsAgreed,
  currentPledgeId,
  handlePaymentSuccess,
  handlePaymentError,
  isProcessing,
  clientSecret,
  dcStripePromise,
  projectPath,
  whopSessionId,
  whopEnvironment,
  whopSavesCard = false,
  intentType,
  dcCheckoutUrl,
  dcSessionId,
  dcCheckoutSurface = "embed",
}: PaymentStepProps) {
  // Hard acknowledgement: the backer must type the statement descriptor
  // (recorded server-side with IP + browser) before any payment surface
  // that can run a charge is rendered. Combined with the terms checkbox
  // into the single `agreedToTerms` gate every form already honours.
  const [descriptorAcknowledged, setDescriptorAcknowledged] = useState(false);
  useEffect(() => {
    setDescriptorAcknowledged(false);
  }, [currentPledgeId]);
  const agreedToTerms = termsAgreed && descriptorAcknowledged;
  // In modify mode, show the charge amount (difference), not the full total
  const displayTotal = isModifyMode && modifyChargeAmount != null ? modifyChargeAmount : total;
  // For upcharge flows (modify / add-items) the Whop form must
  // confirm through the endpoint that captures the upcharge AND applies the
  // pending change, rather than the original-pledge confirm. New pledges pass
  // undefined and keep the default capture + /confirm path.
  const upchargeConfirmUrl =
    currentPledgeId && isModifyMode
      ? `/api/pledges/${currentPledgeId}/confirm-modify`
      : currentPledgeId && isAddItemsMode
        ? `/api/pledges/${currentPledgeId}/confirm-add-items`
        : undefined;
  return (
    <div className="space-y-8">
      {/* Payment method heading */}
      <div>
        <h2 className="text-xl font-semibold mb-3">
          {intentType === "setup_intent"
            ? "Save your payment method"
            : "Confirm your payment method"}
        </h2>
        {isModifyMode ? (
          <p className="text-sm text-muted-foreground leading-relaxed">
            You&apos;re modifying your pledge. Only the additional amount of{" "}
            <span className="font-semibold text-foreground">${displayTotal.toFixed(2)}</span>{" "}
            will be charged to your payment method.
          </p>
        ) : isAddItemsMode ? (
          // Add-items mode - always charged immediately
          <p className="text-sm text-muted-foreground leading-relaxed">
            Your payment method will be charged immediately for these additional items.
            You&apos;ll receive a confirmation email when your purchase is successfully processed.
          </p>
        ) : project?.campaignType === "KEEP_IT_ALL" ? (
          // Keep It All - always charged immediately regardless of funding progress
          <>
            <p className="text-sm text-muted-foreground leading-relaxed">
              This is a <strong>Keep It All</strong> campaign — your payment method will be charged immediately
              when you complete your pledge. The creator keeps all pledges regardless of whether the funding goal is reached.
              You&apos;ll receive a confirmation email when your pledge is successfully processed.
            </p>
            <p className="text-sm text-muted-foreground mt-3 leading-relaxed">
              Any shipping costs and applicable taxes will be charged separately, when the creator is ready to
              begin fulfillment.
            </p>
          </>
        ) : project && Number(project.currentAmount) >= Number(project.goalAmount) ? (
          // All or Nothing - campaign already funded - charged immediately
          <>
            <p className="text-sm text-muted-foreground leading-relaxed">
              This project has already reached its funding goal! Your payment method will be charged immediately
              when you complete your pledge. You&apos;ll receive a confirmation email when your pledge is successfully processed.
            </p>
            <p className="text-sm text-muted-foreground mt-3 leading-relaxed">
              Any shipping costs and applicable taxes will be charged separately, when the creator is ready to
              begin fulfillment.
            </p>
          </>
        ) : (
          // All or Nothing - not yet funded - card saved for later
          <>
            <p className="text-sm text-muted-foreground leading-relaxed">
              We won&apos;t charge you at this time. If the project reaches its funding goal, your payment method will
              be charged when the campaign ends. You&apos;ll receive a confirmation email when your pledge is successfully processed.
            </p>
            <p className="text-sm text-muted-foreground mt-3 leading-relaxed">
              Any shipping costs and applicable taxes will be charged separately, when the creator is ready to
              begin fulfillment.
            </p>
          </>
        )}
      </div>

      {/* Collection plan */}
      <Card>
        <CardContent className="p-0">
          <h3 className="font-medium px-5 pt-5 pb-3">Collection plan</h3>

          {/* Pledge in full option */}
          <div className="border-t px-5 py-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <div className="mt-0.5">
                <div className="w-5 h-5 rounded-full border-2 border-foreground flex items-center justify-center">
                  <div className="w-2.5 h-2.5 rounded-full bg-foreground" />
                </div>
              </div>
              <span className="font-medium">Pledge in full</span>
            </label>
          </div>
        </CardContent>
      </Card>

      {/* Payment method */}
      <Card>
        <CardContent className="p-5">
          <h3 className="font-medium mb-4">Payment</h3>

          {!descriptorAcknowledged && (
            <div className="mb-4">
              <DescriptorAcknowledgement
                pledgeId={currentPledgeId}
                surface="checkout"
                onAcknowledged={() => setDescriptorAcknowledged(true)}
              />
            </div>
          )}

          {/* Show error if any - Stripe removed, kept for DivinityCoin fallback */}
          {/* {paymentError && project?.paymentProcessor === "STRIPE" && (
            <div className="mb-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
              <p className="text-sm text-red-600 dark:text-red-400">{paymentError}</p>
              {isEmailVerificationError(paymentError) ? (
                <VerificationHelp />
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    setPaymentError(null);
                    setClientSecret(null);
                    setIsProcessing(false);
                  }}
                >
                  Try Again
                </Button>
              )}
            </div>
          )} */}

          {/* Payment Form — DivinityCoin / Whop are the supported
              processors. Stripe path remains commented out below for the
              legacy campaigns that still have it stored. */}
          {project?.paymentProcessor === "WHOP" ? (
            /* Whop Embedded Checkout */
            whopSessionId && currentPledgeId ? (
              // A new checkout (a new sessionId) gets a fresh form: Whop
              // builds the order once, when the form mounts.
              <WhopPaymentForm
                key={whopSessionId}
                sessionId={whopSessionId}
                returnTo={`${window.location.pathname}?pledgeId=${encodeURIComponent(currentPledgeId)}`}
                saveCard={whopSavesCard}
                pledgeId={currentPledgeId}
                environment={whopEnvironment}
                agreedToTerms={agreedToTerms}
                isProcessing={isProcessing}
                setIsProcessing={setIsProcessing}
                onSuccess={handlePaymentSuccess}
                onError={handlePaymentError}
                total={displayTotal}
                confirmUrl={upchargeConfirmUrl}
              />
            ) : paymentError ? (
              <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
                <p className="text-sm text-red-600 dark:text-red-400">{paymentError}</p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    setPaymentError(null);
                    setIsProcessing(false);
                  }}
                >
                  Try Again
                </Button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-8">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
                <p className="text-sm text-muted-foreground">Loading Whop checkout...</p>
              </div>
            )
          ) : project?.paymentProcessor === "DIVINITYCOIN" ? (
            /* DivinityCoin Payment. Two surfaces depending on
               DIVINITYCOIN_HOSTED_CHECKOUT (server env flag):
               - off (default): inline Stripe Elements via
                 DCPaymentWrapper, exactly the pre-Phase-2 behavior.
               - on: DC's white-label hosted page in an iframe via
                 DCHostedCheckoutFrame. User stays on icf.com; DC
                 owns the card capture surface inside the frame. */
            dcCheckoutUrl && dcSessionId && currentPledgeId ? (
              agreedToTerms ? (
                dcCheckoutSurface === "redirect" ? (
                  <DCHostedCheckoutRedirect checkoutUrl={dcCheckoutUrl} total={displayTotal} />
                ) : (
                <DCHostedCheckoutFrame
                  checkoutUrl={dcCheckoutUrl}
                  pledgeId={currentPledgeId}
                  sessionId={dcSessionId}
                  onSuccess={handlePaymentSuccess}
                  onFailure={handlePaymentError}
                />
                )
              ) : (
                // Same gate as the Stripe/Whop forms: the Grant Program
                // acknowledgment has to be ticked before a payment surface
                // that can complete a charge is shown. The checkbox lives in
                // the order summary, which sits beside this on a desktop and
                // BELOW it on a phone, so don't say "above".
                <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
                  {descriptorAcknowledged
                    ? "One more step: tick the “I understand that rewards or reimbursements aren’t guaranteed” box in the order summary to continue to secure payment."
                    : "Confirm the statement descriptor above to continue to secure payment."}
                </div>
              )
            ) : clientSecret && dcStripePromise ? (
              <DCPaymentWrapper
                clientSecret={clientSecret}
                dcStripePromise={dcStripePromise}
                pledgeId={currentPledgeId}
                projectPath={projectPath}
                agreedToTerms={agreedToTerms}
                isProcessing={isProcessing}
                setIsProcessing={setIsProcessing}
                onSuccess={handlePaymentSuccess}
                onError={handlePaymentError}
                displayTotal={displayTotal}
                isModifyMode={isModifyMode}
                intentType={intentType}
              />
            ) : (
              <div className="space-y-4">
                {paymentError ? (
                  <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
                    <p className="text-sm text-red-600 dark:text-red-400">{paymentError}</p>
                    {isEmailVerificationError(paymentError) ? (
                      <VerificationHelp />
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        className="mt-2"
                        onClick={() => {
                          setPaymentError(null);
                          setClientSecret(null);
                          setIsProcessing(false);
                        }}
                      >
                        Try Again
                      </Button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center py-8">
                    <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
                    <p className="text-sm text-muted-foreground">Loading payment form...</p>
                  </div>
                )}
              </div>
            )
          ) : (
            /* Stripe Payment - DISABLED */
            /* clientSecret && stripePromise ? (
              <Elements
                key={clientSecret}
                stripe={stripePromise}
                options={{
                  clientSecret,
                  appearance: {
                    theme: "stripe",
                    variables: {
                      colorPrimary: "#028858",
                      fontFamily: "system-ui, -apple-system, sans-serif",
                      borderRadius: "8px",
                      spacingUnit: "5px",
                    },
                    rules: {
                      ".Tab": {
                        borderRadius: "8px",
                        boxShadow: "none",
                      },
                      ".Tab--selected": {
                        borderColor: "#028858",
                        boxShadow: "0 0 0 1.5px #028858",
                      },
                      ".Input": {
                        borderRadius: "8px",
                        boxShadow: "none",
                        padding: "10px 12px",
                      },
                      ".Input:focus": {
                        borderColor: "#028858",
                        boxShadow: "0 0 0 1.5px #028858",
                      },
                      ".Label": {
                        fontWeight: "500",
                        fontSize: "14px",
                        marginBottom: "6px",
                      },
                    },
                  },
                }}
              >
                <StripePaymentForm
                  onSuccess={handlePaymentSuccess}
                  onError={handlePaymentError}
                  agreedToTerms={agreedToTerms}
                  isProcessing={isProcessing}
                  setIsProcessing={setIsProcessing}
                  total={displayTotal}
                  intentType={intentType}
                  pledgeId={currentPledgeId}
                  projectPath={projectPath}
                  buttonLabel={isModifyMode ? `Pay Additional $${displayTotal.toFixed(2)}` : undefined}
                />
              </Elements>
            ) : paymentError ? null : (
              <div className="space-y-4">
                <div className="flex flex-col items-center justify-center py-8">
                  <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
                  <p className="text-sm text-muted-foreground">Loading payment form...</p>
                </div>
              </div>
            ) */
            paymentError ? (
              // The API's actionable message ("this campaign can't take
              // pledges through its current payment method…") used to render
              // as nothing here, leaving legacy-processor campaigns a blank
              // dead end.
              <div className="rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-900 dark:bg-red-950/40">
                <p className="text-sm text-red-600 dark:text-red-400">{paymentError}</p>
                <p className="mt-2 text-sm text-muted-foreground">
                  Go back to choose a different reward, or contact the creator if this keeps happening.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-col items-center justify-center py-8">
                  <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-3" />
                  <p className="text-sm text-muted-foreground">Loading payment form...</p>
                </div>
              </div>
            )
          )}
        </CardContent>
      </Card>
    </div>
  );
}
