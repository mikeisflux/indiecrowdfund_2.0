"use client";

import { apiFetch } from "@/lib/fetch-utils";
import { useState, useEffect, useCallback } from "react";
import { useParams } from "next/navigation";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { loadStripe, Stripe } from "@stripe/stripe-js";
import { Elements } from "@stripe/react-stripe-js";
import { StripePaymentForm } from "@/app/projects/[vanityname]/[slug]/pledge/components/StripePaymentForm";
import { WhopPaymentForm } from "@/app/projects/[vanityname]/[slug]/pledge/components/WhopPaymentForm";
import {
  DollarSign,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ShoppingCart,
  Package,
  Truck,
} from "lucide-react";

interface BalanceDetails {
  pledgeId: string;
  projectTitle: string;
  projectSlug: string;
  backerName: string;
  paymentProcessor: "STRIPE" | "DIVINITYCOIN" | "NMI" | "WHOP" | string;
  reason?: string | null;
  breakdown?: Array<{ label: string; amount: number }>;
  balanceDue: number;
  reward: { title: string; amount: number } | null;
  addons: Array<{ title: string; quantity: number; amount: number }>;
  shippingAmount: number;
  originalAmount: number;
}

interface WhopSession {
  sessionId: string;
  planId: string;
  environment: "production" | "sandbox";
  pledgeId: string;
}

export default function BalancePaymentPage() {
  const params = useParams();
  const token = params?.token as string;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The order turned out to be paid in full: say so plainly, not as an error.
  const [nothingOwed, setNothingOwed] = useState<{ projectTitle: string } | null>(null);
  const [details, setDetails] = useState<BalanceDetails | null>(null);
  const [paymentStarted, setPaymentStarted] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState(false);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [stripePromise, setStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [dcStripePromise, setDcStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [whopSession, setWhopSession] = useState<WhopSession | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [dcIntentId, setDcIntentId] = useState<string | null>(null);

  const fetchDetails = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch(`/api/pay/balance?token=${token}`);
      if (!res.ok) {
        const data = await res.json();
        if (data.nothingOwed) setNothingOwed({ projectTitle: typeof data.projectTitle === "string" ? data.projectTitle : "" });
        setError(data.error || "Failed to load payment details");
        return;
      }
      const data = await res.json();
      setDetails(data);
    } catch {
      setError("Failed to load payment details");
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (token) {
      fetchDetails();
    }
  }, [token, fetchDetails]);

  // Fetch Stripe publishable key
  useEffect(() => {
    if (details?.paymentProcessor === "STRIPE" && !stripePromise) {
      fetch("/api/stripe/config")
        .then(res => res.json())
        .then(data => {
          if (data.publishableKey) {
            setStripePromise(loadStripe(data.publishableKey));
          }
        })
        .catch(() => {
          // Fall back to env var
          const key = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
          if (key) {
            setStripePromise(loadStripe(key));
          }
        });
    }
  }, [details?.paymentProcessor, stripePromise]);

  const handleStartPayment = async () => {
    if (!details) return;
    setPaymentStarted(true);
    setError(null);

    try {
      const res = await apiFetch("/api/pay/balance", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({ token }),
      });

      if (!res.ok) {
        const data = await res.json();
        setError(data.error || "Failed to start payment");
        setPaymentStarted(false);
        return;
      }

      const data = await res.json();

      // PaymentCloud (NMI) charges synchronously against the saved
      // pledge vault — the server returns status=completed and we
      // jump straight to the success screen. No card form needed.
      if (data.paymentProcessor === "NMI" && data.status === "completed") {
        setPaymentSuccess(true);
        setPaymentStarted(false);
        return;
      }

      // Whop campaigns pay through Whop's embedded checkout, same as the
      // survey add-on upcharge.
      if (data.paymentProcessor === "WHOP" && data.sessionId) {
        setWhopSession({
          sessionId: data.sessionId,
          planId: data.planId,
          environment: data.environment === "sandbox" ? "sandbox" : "production",
          pledgeId: data.pledgeId,
        });
        return;
      }

      setClientSecret(data.clientSecret);
      if (typeof data.divinityCoinPaymentId === "string") setDcIntentId(data.divinityCoinPaymentId);

      // For DivinityCoin, load the DC Stripe instance using the publishable key from the API
      if (data.paymentProcessor === "DIVINITYCOIN" && data.publishableKey && !dcStripePromise) {
        setDcStripePromise(loadStripe(data.publishableKey));
      }
    } catch {
      setError("Failed to start payment");
      setPaymentStarted(false);
    }
  };

  // Ask our server to verify with the processor and record the payment.
  // Returns true when recorded. "Pending" means the processor hasn't
  // reported success to us yet; the webhook and the five-minute sweep
  // will record it, so the page says "verifying" rather than "paid".
  const confirmWithServer = useCallback(async (): Promise<"confirmed" | "pending" | "failed"> => {
    try {
      const res = await apiFetch("/api/pay/balance/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, ...(dcIntentId ? { paymentIntentId: dcIntentId } : {}) }),
      });
      if (res.ok) return "confirmed";
      const data = await res.json().catch(() => ({}));
      return data.pending ? "pending" : "failed";
    } catch {
      return "pending";
    }
  }, [token, dcIntentId]);

  const handlePaymentSuccess = async () => {
    setIsProcessing(true);
    // The processor just told the browser the card was charged. Give our
    // verification a few tries before falling back to "verifying".
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await confirmWithServer();
      if (r === "confirmed") {
        setPaymentSuccess(true);
        setIsProcessing(false);
        return;
      }
      if (r === "failed") break;
      await new Promise((res) => setTimeout(res, 2500));
    }
    setIsProcessing(false);
    setVerifying(true);
  };

  // Back from a redirect-style payment (3-D Secure, wallets): the form is
  // not mounted, so nothing else would call confirm.
  useEffect(() => {
    if (!details || paymentSuccess || verifying) return;
    const qs = new URLSearchParams(window.location.search);
    // `whop` is set by /checkout/whop/return after an off-site bank step.
    const whop = qs.get("whop");
    if (whop === "failed" || whop === "canceled") {
      setError(
        whop === "canceled"
          ? "Checkout was cancelled. Nothing was charged."
          : "Your payment didn't go through. Nothing was charged. You can try again."
      );
      return;
    }
    const cameBack =
      whop === "success" ||
      whop === "pending" ||
      qs.get("success") === "true" ||
      qs.get("status") === "success" ||
      qs.get("redirect_status") === "succeeded";
    if (!cameBack) return;
    let cancelled = false;
    (async () => {
      for (let attempt = 0; attempt < 4 && !cancelled; attempt++) {
        const r = await confirmWithServer();
        if (r === "confirmed") {
          setPaymentSuccess(true);
          return;
        }
        if (r === "failed") break;
        await new Promise((res) => setTimeout(res, 2500));
      }
      if (!cancelled) setVerifying(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [details, paymentSuccess, verifying, confirmWithServer]);

  const handlePaymentError = (message: string) => {
    setError(message);
    setIsProcessing(false);
  };

  const formatCurrency = (amount: number) =>
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin mx-auto text-teal-600 mb-4" />
          <p className="text-muted-foreground">Loading payment details...</p>
        </div>
      </div>
    );
  }

  if (nothingOwed) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6 text-center">
            <CheckCircle2 className="h-12 w-12 text-green-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">Nothing is owed</h2>
            <p className="text-muted-foreground">
              Your order{nothingOwed.projectTitle ? <> for <strong>{nothingOwed.projectTitle}</strong></> : null} is paid in
              full. You can ignore the balance email, and no payment was taken.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (error && !details) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6 text-center">
            <AlertCircle className="h-12 w-12 text-red-500 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">Payment Link Error</h2>
            <p className="text-muted-foreground">{error}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (paymentSuccess) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6 text-center">
            <CheckCircle2 className="h-16 w-16 text-green-500 mx-auto mb-4" />
            <h2 className="text-2xl font-bold mb-2">Payment Successful!</h2>
            <p className="text-muted-foreground mb-4">
              Your balance of {formatCurrency(details?.balanceDue || 0)} for <strong>{details?.projectTitle}</strong> has been paid.
            </p>
            <p className="text-sm text-muted-foreground">
              You can close this page. A confirmation will be sent to your email.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (verifying) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6 text-center">
            <Loader2 className="h-12 w-12 animate-spin text-teal-600 mx-auto mb-4" />
            <h2 className="text-2xl font-bold mb-2">Payment received, confirming…</h2>
            <p className="text-muted-foreground mb-4">
              Your card has been charged for <strong>{details?.projectTitle}</strong>. We are confirming it with the payment processor, which can take a few minutes.
            </p>
            <p className="text-sm text-muted-foreground">
              You will get an email receipt once it is recorded. You can close this page; you do not need to pay again.
            </p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!details) return null;

  // Determine which Stripe instance to use based on payment processor
  const activeStripePromise = details.paymentProcessor === "DIVINITYCOIN" ? dcStripePromise : stripePromise;
  const isShipping = details.reason === "shipping";

  return (
    <div className="min-h-screen bg-gray-50 py-12 px-4">
      <div className="max-w-lg mx-auto space-y-6">
        {/* Header */}
        <div className="text-center">
          <h1 className="text-2xl font-bold">{details.projectTitle}</h1>
          <p className="text-muted-foreground mt-1">{isShipping ? "Shipping Payment" : "Balance Payment"}</p>
        </div>

        {/* Order Summary */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              {isShipping ? <Truck className="h-5 w-5 text-teal-600" /> : <ShoppingCart className="h-5 w-5 text-teal-600" />}
              {isShipping ? "Shipping for Your Order" : "Order Summary"}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">
              {isShipping
                ? <>Hi {details.backerName}, your rewards are getting ready to ship. Shipping for your order is being collected now:</>
                : <>Hi {details.backerName}, your order has been updated. Here&apos;s a summary:</>}
            </p>

            {details.breakdown && details.breakdown.length > 0 && (
              <div className="rounded-lg border border-teal-200 bg-teal-50/50 p-3 text-sm space-y-1">
                {details.breakdown.map((l, i) => (
                  <div key={i} className="flex justify-between">
                    <span>{l.label}</span>
                    <span className="font-medium">{formatCurrency(l.amount)}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-2 text-sm">
              {details.reward && (
                <div className="flex justify-between items-center py-2 border-b">
                  <div className="flex items-center gap-2">
                    <Package className="h-4 w-4 text-muted-foreground" />
                    <span>{details.reward.title}</span>
                  </div>
                  <span>{formatCurrency(details.reward.amount)}</span>
                </div>
              )}

              {details.addons.map((addon, i) => (
                <div key={i} className="flex justify-between items-center py-2 border-b">
                  <div>
                    <span>{addon.title}</span>
                    {addon.quantity > 1 && (
                      <Badge variant="secondary" className="ml-2 text-xs">x{addon.quantity}</Badge>
                    )}
                  </div>
                  <span>{formatCurrency(addon.amount * addon.quantity)}</span>
                </div>
              ))}

              {details.shippingAmount > 0 && (
                <div className="flex justify-between items-center py-2 border-b">
                  <span>Shipping</span>
                  <span>{formatCurrency(details.shippingAmount)}</span>
                </div>
              )}

              <div className="flex justify-between items-center py-2 text-muted-foreground">
                <span>Previously Paid</span>
                <span>-{formatCurrency(details.originalAmount)}</span>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Balance Due */}
        <Card className="border-teal-300 bg-teal-50/50">
          <CardContent className="pt-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <DollarSign className="h-5 w-5 text-teal-600" />
                <span className="font-medium text-lg">Balance Due</span>
              </div>
              <span className="text-2xl font-bold text-teal-600">
                {formatCurrency(details.balanceDue)}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Payment Section */}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-4">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 text-red-500" />
              <p className="text-sm text-red-700">{error}</p>
            </div>
          </div>
        )}

        {!paymentStarted && (
          <Button
            className="w-full bg-teal-600 hover:bg-teal-700 h-12 text-lg"
            onClick={handleStartPayment}
          >
            <DollarSign className="h-5 w-5 mr-2" />
            Pay {formatCurrency(details.balanceDue)}
          </Button>
        )}

        {paymentStarted && whopSession && (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Payment Details</CardTitle>
            </CardHeader>
            <CardContent>
              <WhopPaymentForm
                sessionId={whopSession.sessionId}
                key={whopSession.sessionId}
                pledgeId={whopSession.pledgeId}
                environment={whopSession.environment}
                agreedToTerms={true}
                isProcessing={isProcessing}
                setIsProcessing={setIsProcessing}
                onSuccess={() => setPaymentSuccess(true)}
                onError={(message) => {
                  // The embed completed but our confirm said "not yet":
                  // the webhook / sweep will record it; don't make the
                  // backer pay twice.
                  if (/not completed/i.test(message)) setVerifying(true);
                  else handlePaymentError(message);
                }}
                total={details.balanceDue}
                confirmUrl={`/api/pay/balance/confirm?token=${encodeURIComponent(token)}`}
                returnTo={`/pay/balance/${token}`}
              />
            </CardContent>
          </Card>
        )}

        {paymentStarted && clientSecret && activeStripePromise && (
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Payment Details</CardTitle>
            </CardHeader>
            <CardContent>
              <Elements
                key={clientSecret}
                stripe={activeStripePromise}
                options={{
                  clientSecret,
                  appearance: {
                    theme: "stripe",
                    variables: {
                      colorPrimary: "#0d9488",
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
                        borderColor: "#0d9488",
                        boxShadow: "0 0 0 1.5px #0d9488",
                      },
                      ".Input": {
                        borderRadius: "8px",
                        boxShadow: "none",
                        padding: "10px 12px",
                      },
                      ".Input:focus": {
                        borderColor: "#0d9488",
                        boxShadow: "0 0 0 1.5px #0d9488",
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
                  isProcessing={isProcessing}
                  setIsProcessing={setIsProcessing}
                  total={details.balanceDue}
                  intentType="payment_intent"
                  buttonLabel={`Pay ${formatCurrency(details.balanceDue)}`}
                  returnUrl={`${window.location.origin}/pay/balance/${token}?success=true`}
                />
              </Elements>
            </CardContent>
          </Card>
        )}

        {paymentStarted && !clientSecret && !whopSession && (
          <div className="text-center py-8">
            <Loader2 className="h-8 w-8 animate-spin mx-auto text-teal-600 mb-4" />
            <p className="text-muted-foreground">Setting up payment...</p>
          </div>
        )}

        {paymentStarted && clientSecret && !activeStripePromise && (
          <div className="text-center py-8">
            <Loader2 className="h-8 w-8 animate-spin mx-auto text-teal-600 mb-4" />
            <p className="text-muted-foreground">Loading payment form...</p>
          </div>
        )}

        {/* Security Note */}
        <p className="text-center text-xs text-muted-foreground">
          Payments are processed securely. Your payment details are never stored on our servers.
        </p>
      </div>
    </div>
  );
}
