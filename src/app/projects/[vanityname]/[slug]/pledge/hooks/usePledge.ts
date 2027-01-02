"use client";

import { readWhopOutcome } from "@/lib/payments/whop/return-url";
import { apiFetch } from "@/lib/fetch-utils";
import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useSearchParams, useParams, useRouter } from "next/navigation";
import { useSession } from "@/components/providers/auth-provider";
import { loadStripe } from "@stripe/stripe-js/pure";
import type { Stripe } from "@stripe/stripe-js";
import { ProjectData, RewardData, AddonData, Step } from "../types";
import { detectUserCountry } from "../constants";
import {
  getShippingCost,
  createAdditionalItemsPurchase as createAdditionalItemsAPI,
  createPledgeForPayment as createPledgeAPI,
  confirmPayment,
  modifyPledge as modifyPledgeAPI,
} from "../utils";

export function usePledge() {
  const params = useParams();
  const searchParams = useSearchParams();
  const router = useRouter();
  const { status: authStatus } = useSession();

  const vanityname = (params?.vanityname as string) || "";
  const slug = (params?.slug as string) || "";
  const projectPath = `/projects/${vanityname}/${slug}`;

  const rewardId = searchParams?.get("reward") ?? null;
  const amountParam = searchParams?.get("amount") ?? null;
  const successParam = searchParams?.get("success") ?? null;
  const addItemsParam = searchParams?.get("addItems") ?? null;
  const modifyParam = searchParams?.get("modify") ?? null;
  const pledgeIdParam = searchParams?.get("pledgeId") ?? null;
  // Stripe appends `setup_intent` to the return_url when a SetupIntent
  // confirmation needed a full-page redirect (3DS) — its presence tells
  // handleSuccessRedirect to finish via the DC saved-card flow.
  const setupIntentParam = searchParams?.get("setup_intent") ?? null;
  // DC appends `session_id` when returning from the white-label hosted
  // checkout flow (Phase 2+) — its presence routes handleSuccessRedirect
  // through /confirm-dc-checkout instead of /confirm or /confirm-dc-setup.
  const dcSessionIdParam = searchParams?.get("session_id") ?? null;
  // Whop's embed returnUrl comes back as ?status=success&pledgeId=…
  // (+receiptId). After a full-page redirect (3DS, mobile) the wizard
  // remounts on the reward picker, so the WhopPaymentForm effect that
  // handles this never mounts — the return has to be handled here.
  // Current Whop form: /checkout/whop/return has already confirmed with
  // our server and forwards here with ?whop=<outcome>&pledgeId=…
  const whopOutcomeParam = searchParams ? readWhopOutcome(searchParams) : null;
  // Older Whop embed (kept for links already in flight).
  const whopStatusParam = searchParams?.get("status") ?? null;
  const whopReceiptParam = searchParams?.get("receiptId") ?? null;

  // Redirect to login if not authenticated
  useEffect(() => {
    if (authStatus === "unauthenticated") {
      const returnUrl = encodeURIComponent(`${projectPath}/pledge${rewardId ? `?reward=${rewardId}` : ""}`);
      router.push(`/login?callbackUrl=${returnUrl}`);
    }
  }, [authStatus, router, projectPath, rewardId]);

  // Data state
  const [project, setProject] = useState<ProjectData | null>(null);
  const [allRewards, setAllRewards] = useState<RewardData[]>([]);
  const [selectedReward, setSelectedReward] = useState<RewardData | null>(null);
  const [addons, setAddons] = useState<AddonData[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pledgeWithoutReward, setPledgeWithoutReward] = useState(false);
  const [customPledgeAmount, setCustomPledgeAmount] = useState(amountParam ? Math.max(1, parseFloat(amountParam) || 1) : 10);

  // UI state
  const [step, setStep] = useState<Step>(rewardId || addItemsParam || modifyParam ? "addons" : "rewards");
  const [selectedAddons, setSelectedAddons] = useState<Record<string, number>>({});
  const [bonusSupport, setBonusSupport] = useState<number>(0);
  const [shippingCountry, setShippingCountry] = useState(() => {
    if (typeof window !== "undefined") return detectUserCountry();
    return "US";
  });
  const [hasSavedAddress, setHasSavedAddress] = useState<boolean | null>(null);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isAddItemsMode] = useState(!!addItemsParam);
  const [isModifyMode] = useState(!!modifyParam);
  const [modifyPledgeId] = useState<string | null>(modifyParam);
  const [existingPledgeId] = useState<string | null>(addItemsParam);
  const [originalPledgeAmount, setOriginalPledgeAmount] = useState<number>(0);
  const [modifyChargeAmount, setModifyChargeAmount] = useState<number | null>(null);

  // Stripe state (stripePromise removed - platform Stripe disabled, replaced by PayPal)
  const [dcStripePromise, setDcStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [intentType, setIntentType] = useState<"payment_intent" | "setup_intent">("setup_intent");
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [currentPledgeId, setCurrentPledgeId] = useState<string | null>(null);
  // PayPal state
  const [paypalOrderId, setPaypalOrderId] = useState<string | null>(null);
  const [paypalClientId, setPaypalClientId] = useState<string | null>(null);
  const [paypalMode, setPaypalMode] = useState<string>("live");
  // PayPal Connect (marketplace) — the seller's merchant id for the buyer SDK
  const [paypalConnectMerchantId, setPaypalConnectMerchantId] = useState<string | null>(null);
  // Whop state
  const [whopSessionId, setWhopSessionId] = useState<string | null>(null);
  const [whopPlanId, setWhopPlanId] = useState<string | null>(null);
  // True when the Whop checkout only saves a card (All-or-Nothing below goal).
  const [whopSavesCard, setWhopSavesCard] = useState(false);
  const [whopEnvironment, setWhopEnvironment] = useState<"production" | "sandbox">("production");
  // DivinityCoin white-label hosted checkout state (Phase 2+,
  // server-gated by DIVINITYCOIN_HOSTED_CHECKOUT). When set, the
  // PaymentStep mounts an iframe of checkoutUrl on the pledge page
  // and polls /confirm-dc-checkout for terminal state. dcSessionId
  // is the cs_... persisted on the pledge — also accepted by the
  // confirm route as the session lookup key.
  const [dcCheckoutUrl, setDcCheckoutUrl] = useState<string | null>(null);
  const [dcSessionId, setDcSessionId] = useState<string | null>(null);
  // "embed" mounts DC's page in an iframe; "redirect" shows a button that
  // navigates the whole browser to DC (phones and in-app browsers, where
  // the iframe's card field can't take keyboard focus).
  const [dcCheckoutSurface, setDcCheckoutSurface] = useState<"embed" | "redirect">("embed");

  const creatingPaymentRef = useRef(false);

  // Fetch saved address
  useEffect(() => {
    if (authStatus !== "authenticated") return;
    async function fetchSavedAddress() {
      try {
        const res = await fetch("/api/backer/addresses");
        if (!res.ok) return;
        const data = await res.json();
        const addresses = data.addresses || [];
        if (addresses.length > 0) {
          setHasSavedAddress(true);
          const defaultAddr = addresses.find((a: { isDefault: boolean }) => a.isDefault) || addresses[0];
          if (defaultAddr?.country) setShippingCountry(defaultAddr.country);
        } else {
          setHasSavedAddress(false);
        }
      } catch {
        setHasSavedAddress(false);
      }
    }
    fetchSavedAddress();
  }, [authStatus]);

  // Load existing pledge in modify mode
  useEffect(() => {
    async function loadExistingPledge() {
      if (!modifyPledgeId) return;
      try {
        const res = await fetch(`/api/pledges/${modifyPledgeId}`);
        if (!res.ok) return;
        const data = await res.json();
        const existingPledge = data.pledge;
        setOriginalPledgeAmount(existingPledge.amount);
        // NOTE: reward is restored by fetchData via getExistingPledgeRewardId — do NOT clear it here
        if (!existingPledge.reward) {
          // Pledge had no reward tier (custom amount pledge)
          setPledgeWithoutReward(true);
          setCustomPledgeAmount(existingPledge.amount);
        }
        // Prefer the pending (unconfirmed) addon set if one exists — even if
        // empty — so a user returning to a half-finished modify sees their
        // last intended state instead of the committed pre-change addons.
        if (existingPledge.pendingModification) {
          const pendingAddons = existingPledge.pendingModification.addons || [];
          const addonMap: Record<string, number> = {};
          for (const addon of pendingAddons) addonMap[addon.id] = addon.quantity;
          setSelectedAddons(addonMap);
        } else if (existingPledge.addons?.length > 0) {
          const addonMap: Record<string, number> = {};
          for (const addon of existingPledge.addons) addonMap[addon.id] = addon.quantity;
          setSelectedAddons(addonMap);
        }
      } catch (err) {
        console.error("Failed to load existing pledge:", err);
      }
    }
    loadExistingPledge();
  }, [modifyPledgeId]);

  // Handle success redirect
  useEffect(() => {
    async function handleSuccessRedirect() {
      if (whopOutcomeParam && pledgeIdParam) {
        // "pending" = paid or saved at Whop, our confirm not in yet; the
        // signature-verified webhook completes it within moments. Still a
        // success from the backer's point of view.
        if (whopOutcomeParam === "success" || whopOutcomeParam === "pending") {
          setStep("success");
          return;
        }
        setPaymentError(
          (whopOutcomeParam === "canceled" ? "Checkout was cancelled." : "Your payment didn't go through.") +
            " Your card was not charged. Pick your reward again to retry."
        );
        setStep("rewards");
        return;
      }
      if (whopStatusParam === "success" && pledgeIdParam) {
        try {
          const res = await apiFetch(`/api/whop/confirm/${pledgeIdParam}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ receiptId: whopReceiptParam }),
          });
          // 409 = Whop hasn't reported the payment yet; the signature-
          // verified webhook completes it within moments. Still a success
          // from the backer's point of view.
          if (!res.ok && res.status !== 409) console.error("Failed to confirm Whop pledge after redirect");
        } catch (error) {
          console.error("Error confirming Whop pledge after redirect:", error);
        }
        setStep("success");
        return;
      }
      if (successParam === "true") {
        if (pledgeIdParam) {
          try {
            // Dispatch order matters:
            //   1. dcSessionIdParam → DC's white-label hosted checkout
            //      flow (Phase 2+). The user just returned from
            //      divinitycoin.com/checkout/cs_...; /confirm-dc-checkout
            //      reconciles via get-checkout-session and runs
            //      commitDcPledge for SETUP mode.
            //   2. setupIntentParam → DC inline-Elements SetupIntent
            //      did a full-page 3DS redirect; /confirm-dc-setup
            //      resolves the saved card from the SetupIntent.
            //   3. neither → KIA / already-funded-AoN / Stripe / PayPal
            //      immediate-charge flow; /confirm closes out the PI.
            //      /confirm rejects non-chargedImmediately pledges so
            //      it must NOT be hit on saved-card flows.
            let res: Response;
            if (dcSessionIdParam) {
              res = await apiFetch(`/api/pledges/${pledgeIdParam}/confirm-dc-checkout`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ sessionId: dcSessionIdParam }),
              });
            } else if (setupIntentParam) {
              res = await apiFetch(`/api/pledges/${pledgeIdParam}/confirm-dc-setup`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ setupIntentId: setupIntentParam }),
              });
            } else {
              res = await apiFetch(`/api/pledges/${pledgeIdParam}/confirm`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
              });
            }
            if (!res.ok) {
              console.error("Failed to confirm pledge after redirect");
              // A phone coming back from DC's top-level page with a declined
              // or cancelled session must not be shown the success screen.
              // 202 = DC still settling / webhook race; that is a success
              // from the backer's point of view and the cron finishes it.
              if (dcSessionIdParam && res.status !== 202) {
                const data = await res.json().catch(() => ({}));
                setPaymentError(
                  (data.message || data.error || "Your payment didn't go through.") +
                    " Your card was not charged. Pick your reward again to retry."
                );
                setStep("rewards");
                return;
              }
            }
          } catch (error) {
            console.error("Error confirming pledge after redirect:", error);
          }
        }
        setStep("success");
      }
    }
    handleSuccessRedirect();
  }, [successParam, pledgeIdParam, setupIntentParam, dcSessionIdParam, whopStatusParam, whopReceiptParam, whopOutcomeParam]);

  // Initialize Stripe - DISABLED: Replaced by PayPal
  // useEffect(() => {
  //   async function initStripe() {
  //     try {
  //       const res = await fetch("/api/stripe/config");
  //       const data = await res.json();
  //       if (data.publishableKey) setStripePromise(loadStripe(data.publishableKey));
  //     } catch (err) {
  //       console.error("Failed to load Stripe config:", err);
  //     }
  //   }
  //   initStripe();
  // }, []);

  // Load Whop plan ID and environment when project uses Whop
  useEffect(() => {
    if (!project || project.paymentProcessor !== "WHOP") return;
    async function initWhop() {
      try {
        const res = await fetch("/api/whop/config");
        if (!res.ok) return;
        const data = await res.json();
        if (data.planId) setWhopPlanId(data.planId);
        if (data.environment) setWhopEnvironment(data.environment as "production" | "sandbox");
      } catch (err) {
        console.error("Failed to load Whop config:", err);
      }
    }
    initWhop();
  }, [project]);

  // Calculate totals
  const rewardAmount = pledgeWithoutReward ? customPledgeAmount : (Number(selectedReward?.amount) || 0);
  const rewardShipping = selectedReward
    ? getShippingCost(selectedReward.shippingCost, selectedReward.shippingType, shippingCountry)
    : 0;

  const addonsTotal = Object.entries(selectedAddons).reduce((sum, [id, qty]) => {
    const addon = addons.find((a) => a.id === id);
    return sum + (Number(addon?.amount) || 0) * qty;
  }, 0);

  const addonsShipping = Object.entries(selectedAddons).reduce((sum, [id, qty]) => {
    const addon = addons.find((a) => a.id === id);
    if (!addon) return sum;
    return sum + getShippingCost(addon.shippingCost, addon.shippingType, shippingCountry) * qty;
  }, 0);

  const subtotal = rewardAmount + addonsTotal + bonusSupport;
  const totalShipping = rewardShipping + addonsShipping;
  const total = subtotal + totalShipping;
  const addItemsTotal = addonsTotal + addonsShipping;

  // Reset guard on state clear. dcCheckoutUrl participates here so
  // the auto-create effect doesn't fire a second pledge while the
  // hosted-checkout iframe is mounted (which has its own session +
  // pledge already in flight).
  useEffect(() => {
    if (!clientSecret && !paypalOrderId && !whopSessionId && !dcCheckoutUrl && !paymentError && !isProcessing) creatingPaymentRef.current = false;
  }, [clientSecret, paypalOrderId, whopSessionId, dcCheckoutUrl, paymentError, isProcessing]);

  // The cart as it was when the payment handle (DC checkout session,
  // PaymentIntent, Whop session, PayPal order) was created. Every one of
  // those carries a fixed amount. A backer who reaches Payment, goes back
  // to Add-ons, changes the cart and comes forward again used to be shown
  // the OLD session: the auto-create effect bails while a handle exists,
  // so our summary said $145 and DC's checkout still charged $180. When
  // the cart no longer matches the handle, drop the handle; the
  // auto-create effect then opens a fresh session for the real total
  // (the server reuses the same PENDING pledge row and keys the DC
  // session on the amount, so a changed cart always gets a new one).
  const cartSignature = JSON.stringify({
    reward: selectedReward?.id ?? null,
    noReward: pledgeWithoutReward,
    custom: pledgeWithoutReward ? customPledgeAmount : null,
    addons: Object.entries(selectedAddons).sort(([a], [b]) => a.localeCompare(b)),
    bonus: bonusSupport,
    country: shippingCountry,
  });
  const cartAtPaymentRef = useRef<string | null>(null);
  useEffect(() => {
    const at = cartAtPaymentRef.current;
    if (at === null || at === cartSignature) return;
    if (step === "success") return;
    cartAtPaymentRef.current = null;
    const hasHandle = !!(dcCheckoutUrl || clientSecret || whopSessionId || paypalOrderId || currentPledgeId);
    if (!hasHandle) return;
    setDcCheckoutUrl(null);
    setDcSessionId(null);
    setClientSecret(null);
    setWhopSessionId(null);
    setWhopSavesCard(false);
    setWhopPlanId(null);
    setPaypalOrderId(null);
    setCurrentPledgeId(null);
    setModifyChargeAmount(null);
    setPaymentError(null);
    setIsProcessing(false);
    creatingPaymentRef.current = false;
  }, [cartSignature, step, dcCheckoutUrl, clientSecret, whopSessionId, paypalOrderId, currentPledgeId]);

  const createAdditionalItemsPurchase = async () => {
    if (!project || !existingPledgeId || Object.keys(selectedAddons).length === 0) return;
    if (clientSecret || currentPledgeId) return;
    if (creatingPaymentRef.current) return;
    creatingPaymentRef.current = true;
    cartAtPaymentRef.current = cartSignature;
    setIsProcessing(true);
    setPaymentError(null);
    try {
      const result = await createAdditionalItemsAPI(existingPledgeId, selectedAddons, addItemsTotal);
      setCurrentPledgeId(result.pledgeId);
      if (result.ok) {
        // Charged on the saved card and applied — nothing left to collect.
        setIsProcessing(false);
        setStep("success");
        return;
      }
      if (result.paymentMethod === "WHOP" && result.sessionId) {
        setWhopSessionId(result.sessionId);
        if (result.planId) setWhopPlanId(result.planId);
        if (result.environment) setWhopEnvironment(result.environment === "sandbox" ? "sandbox" : "production");
        setIsProcessing(false);
        return;
      }
      if (result.publishableKey && !dcStripePromise) setDcStripePromise(loadStripe(result.publishableKey));
      if (!result.clientSecret) throw new Error("Invalid payment response - missing client secret");
      setClientSecret(result.clientSecret);
      setIntentType((result.type || "payment_intent") as "payment_intent" | "setup_intent");
      setIsProcessing(false);
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Failed to create additional items purchase");
      setIsProcessing(false);
      creatingPaymentRef.current = false;
    }
  };

  const submitModifyPledge = async () => {
    if (!project || !modifyPledgeId) return;
    if (currentPledgeId) return;
    if (creatingPaymentRef.current) return;
    creatingPaymentRef.current = true;
    cartAtPaymentRef.current = cartSignature;
    setIsProcessing(true);
    setPaymentError(null);
    try {
      const addonsWithQuantity = Object.entries(selectedAddons).map(([id, quantity]) => ({ id, quantity }));
      const result = await modifyPledgeAPI(modifyPledgeId, selectedReward?.id || "no-reward", addonsWithQuantity, total, totalShipping, shippingCountry);
      if (result.requiresPayment) {
        // Upcharge required. Mount the matching payment form for the
        // project's processor; on success PaymentStep fires
        // handlePaymentSuccess, which calls /confirm-modify to actually
        // charge, apply the add-ons, and update the pledge amount.
        const chargeAmount = total - originalPledgeAmount;
        setModifyChargeAmount(chargeAmount > 0 ? chargeAmount : null);
        setCurrentPledgeId(modifyPledgeId);
        if (result.paypalOrderId) {
          // PayPal upcharge: drive the PayPal buttons off paypalOrderId.
          setPaypalOrderId(result.paypalOrderId);
          if (result.paypalClientId) setPaypalClientId(result.paypalClientId);
          if (result.paypalMode) setPaypalMode(result.paypalMode);
          setIsProcessing(false);
        } else if (result.sessionId) {
          // Whop upcharge: mount the embedded Whop checkout.
          setWhopSessionId(result.sessionId);
          if (result.planId) setWhopPlanId(result.planId);
          if (result.environment) setWhopEnvironment(result.environment);
          setIsProcessing(false);
        } else if (result.clientSecret) {
          // DivinityCoin upcharge: Stripe-style PaymentIntent.
          setClientSecret(result.clientSecret);
          setIntentType("payment_intent");
          if (result.publishableKey && !dcStripePromise) setDcStripePromise(loadStripe(result.publishableKey));
          setIsProcessing(false);
        } else {
          // requiresPayment with no usable payment handle — don't fake
          // success on an unpaid, unapplied modification.
          setPaymentError("We couldn't start the payment for this change. Please try again or contact support.");
          setIsProcessing(false);
          creatingPaymentRef.current = false;
        }
      } else {
        // No additional payment needed (e.g. lowered/unchanged amount) —
        // the server already applied the change.
        setCurrentPledgeId(modifyPledgeId);
        setStep("success");
        setIsProcessing(false);
      }
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Failed to modify pledge");
      setIsProcessing(false);
      creatingPaymentRef.current = false;
    }
  };

  const createPledgeForPayment = async () => {
    if (!project || (!selectedReward && !pledgeWithoutReward)) return;
    if (clientSecret || paypalOrderId || whopSessionId || dcCheckoutUrl) return;
    if (currentPledgeId) return;
    if (creatingPaymentRef.current) return;
    // Block pledge creation when the cart contains shippable items and
    // the backer has no saved address. Shipping cost is calculated off
    // the saved profile address; without it we can't charge the right
    // shipping rate, and the creator can't run AVS on the resulting
    // sale either. The AddressWarning banner already nudges the user
    // upstream — this is the hard gate.
    const cartHasShipping =
      (selectedReward && selectedReward.shippingType !== "NO_SHIPPING") ||
      Object.entries(selectedAddons).some(([id, qty]) => {
        if (!qty) return false;
        const addon = addons.find((a) => a.id === id);
        return addon && addon.shippingType !== "NO_SHIPPING";
      });
    if (cartHasShipping && hasSavedAddress === false) {
      setPaymentError(
        "Please add your shipping address to your profile before pledging. Open Dashboard → Backer → Addresses to add one."
      );
      return;
    }
    creatingPaymentRef.current = true;
    cartAtPaymentRef.current = cartSignature;
    setIsProcessing(true);
    setPaymentError(null);
    try {
      const result = await createPledgeAPI(project.id, selectedReward?.id || null, selectedAddons, total, totalShipping, shippingCountry);
      setCurrentPledgeId(result.pledgeId);
      if (result.alreadyPaid) {
        // They paid on an earlier visit and the server has just recorded
        // it. Show the pledge, never a second card form.
        setIsProcessing(false);
        setStep("success");
        return;
      }
      if (result.paypalOrderId) {
        // PayPal flow: no clientSecret, use paypalOrderId directly.
        // PayPal Connect additionally carries the seller's merchant id.
        setPaypalOrderId(result.paypalOrderId);
        if (result.paypalConnectMerchantId) setPaypalConnectMerchantId(result.paypalConnectMerchantId);
      } else if (result.whopSessionId) {
        // Whop flow: use sessionId for embedded checkout
        setWhopSessionId(result.whopSessionId);
        const savesCard = result.type === "whop_setup";
        setWhopSavesCard(savesCard);
        setIntentType(savesCard ? "setup_intent" : "payment_intent");
        // The server decides the processor when the pledge is created. If
        // payment routing changed after this page loaded, follow the
        // server so the matching payment form is shown.
        setProject((p) => (p && p.paymentProcessor !== "WHOP" ? { ...p, paymentProcessor: "WHOP" } : p));
      } else if (result.type === "hosted_checkout" && result.checkoutUrl && result.sessionId) {
        setProject((p) => (p && p.paymentProcessor === "WHOP" ? { ...p, paymentProcessor: "DIVINITYCOIN" } : p));
        // DivinityCoin white-label hosted checkout (Phase 2+,
        // gated by DIVINITYCOIN_HOSTED_CHECKOUT on the server).
        // We keep the user on indiecrowdfund.com and mount DC's
        // checkout page in an iframe via DCHostedCheckoutFrame on
        // the PaymentStep. The iframe polls
        // /api/pledges/[id]/confirm-dc-checkout for terminal state
        // and fires onSuccess / onFailure when DC reports complete /
        // failed / expired / canceled. No Stripe loaded on our
        // origin; no full-page redirect.
        setDcCheckoutUrl(result.checkoutUrl);
        setDcSessionId(result.sessionId);
        setDcCheckoutSurface(result.checkoutSurface === "redirect" ? "redirect" : "embed");
      } else {
        if (!result.clientSecret) throw new Error("Invalid payment response - missing client secret");
        if (result.publishableKey && !dcStripePromise) setDcStripePromise(loadStripe(result.publishableKey));
        setClientSecret(result.clientSecret);
        setIntentType((result.type || "setup_intent") as "payment_intent" | "setup_intent");
        setProject((p) => (p && p.paymentProcessor === "WHOP" ? { ...p, paymentProcessor: "DIVINITYCOIN" } : p));
      }
      setIsProcessing(false);
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Failed to create pledge");
      setIsProcessing(false);
      creatingPaymentRef.current = false;
    }
  };

  // Auto-create pledge on payment step
  useEffect(() => {
    if (isModifyMode) {
      if (step === "payment" && !clientSecret && !currentPledgeId && !isProcessing && !paymentError && project && modifyPledgeId) submitModifyPledge();
    } else if (isAddItemsMode) {
      if (step === "payment" && !clientSecret && !currentPledgeId && !isProcessing && !paymentError && project && Object.keys(selectedAddons).length > 0) createAdditionalItemsPurchase();
    } else {
      if (step === "payment" && !clientSecret && !paypalOrderId && !whopSessionId && !dcCheckoutUrl && !currentPledgeId && !isProcessing && !paymentError && project && (selectedReward || pledgeWithoutReward)) createPledgeForPayment();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, project, selectedReward, pledgeWithoutReward, clientSecret, dcCheckoutUrl, currentPledgeId, isProcessing, paymentError, isAddItemsMode, isModifyMode, selectedAddons]);

  const getExistingPledgeRewardId = async (pledgeId: string): Promise<string | null> => {
    try {
      const res = await fetch(`/api/pledges/${pledgeId}`);
      if (!res.ok) return null;
      const data = await res.json();
      // Pending unconfirmed reward swap wins over the committed reward —
      // otherwise the form renders with the original reward and the next
      // save overwrites the pending change with the pre-swap rewardId.
      return data.pledge?.pendingModification?.rewardId ?? data.pledge?.reward?.id ?? null;
    } catch {
      return null;
    }
  };

  // Fetch project and reward data
  const fetchData = useCallback(async () => {
    if (!slug || !vanityname) return;
    setIsLoading(true);
    setError(null);
    try {
      const apiUrl = `/api/projects/vanity/${vanityname}/${slug}`;
      const projectRes = await fetch(apiUrl);
      if (!projectRes.ok) throw new Error("Project not found");
      const responseData = await projectRes.json();
      const projectData = responseData.project;

      const formattedProject: ProjectData = {
        id: projectData.id, title: projectData.title, slug: projectData.slug,
        imageUrl: projectData.imageUrl || "",
        // checkoutProcessor is where a pledge made now is charged; it can
        // differ from the campaign's stored processor (payment routing).
        paymentProcessor: projectData.checkoutProcessor || projectData.paymentProcessor || "STRIPE",
        campaignType: projectData.campaignType || "ALL_OR_NOTHING",
        hasAdultContent: projectData.hasAdultContent || false, estimatedDelivery: projectData.estimatedDelivery || "",
        currentAmount: projectData.currentAmount || 0, goalAmount: projectData.goalAmount || 0,
        endDate: projectData.endDate || null,
        // Chooses the add-on step's UI. This object maps fields explicitly, so
        // anything the step needs has to be listed here — a missing key is not
        // a type error when the field is optional, it just silently selects
        // the v1 layout.
        layoutVersion: projectData.layoutVersion ?? 1,
        creator: { id: projectData.creator?.id || "", name: projectData.creator?.name || "Creator", location: projectData.location || "", image: projectData.creator?.image || "" },
      };

      // Pre-order store: an ended campaign that still takes orders lets
      // the checkout proceed (the API enforces the same rule).
      if (
        formattedProject.endDate &&
        new Date(formattedProject.endDate) < new Date() &&
        !projectData.acceptingPreOrders
      ) {
        setError("This campaign has ended and is no longer accepting pledges.");
        setIsLoading(false);
        return;
      }

      setProject(formattedProject);

      const rewards = responseData.rewards || [];
      const addonsFromApi = responseData.addons || [];

      const tierRewards = rewards.filter((r: { type?: string }) => r.type === "TIER" || !r.type);
      const formattedTiers: RewardData[] = tierRewards.map((reward: {
        id: string; title: string; description?: string; amount: number;
        shippingCost?: Record<string, number> | number; shippingType?: string;
        shippingCountries?: string[]; imageUrl?: string; estimatedDelivery?: string;
        quantityClaimed?: number; items?: { title: string }[];
        unlockAtAmount?: number | null;
      }) => ({
        id: reward.id, title: reward.title, description: reward.description || "",
        amount: reward.amount, shippingCost: reward.shippingCost || {},
        shippingType: reward.shippingType || "NO_SHIPPING", shippingCountries: reward.shippingCountries || [],
        imageUrl: reward.imageUrl || "",
        estimatedDelivery: reward.estimatedDelivery
          ? new Date(reward.estimatedDelivery).toLocaleDateString("en-US", { month: "long", year: "numeric" }) : "",
        quantityClaimed: reward.quantityClaimed || 0,
        unlockAtAmount: reward.unlockAtAmount ?? null,
        items: (reward.items || []).map((item: { title: string }) => ({ title: item.title, quantity: 1 })),
      }));
      setAllRewards(formattedTiers);

      const effectiveRewardId = rewardId || (modifyPledgeId ? await getExistingPledgeRewardId(modifyPledgeId) : null);
      if (effectiveRewardId) {
        const reward = rewards.find((r: { id: string }) => r.id === effectiveRewardId);
        if (reward) {
          setSelectedReward({
            id: reward.id, title: reward.title, description: reward.description || "",
            amount: reward.amount, shippingCost: reward.shippingCost || {},
            shippingType: reward.shippingType || "NO_SHIPPING", shippingCountries: reward.shippingCountries || [],
            imageUrl: reward.imageUrl || "",
            estimatedDelivery: reward.estimatedDelivery
              ? new Date(reward.estimatedDelivery).toLocaleDateString("en-US", { month: "long", year: "numeric" }) : "",
            quantityClaimed: reward.quantityClaimed || 0,
            unlockAtAmount: reward.unlockAtAmount ?? null,
            items: (reward.items || []).map((item: { title: string }) => ({ title: item.title, quantity: 1 })),
          });
        }
      }

      const formattedAddons: AddonData[] = addonsFromApi.map((addon: {
        id: string; title: string; description?: string; amount: number;
        shippingCost?: Record<string, number> | number; shippingType?: string;
        shippingCountries?: string[]; imageUrl?: string; estimatedDelivery?: string;
        quantityAvailable?: number; quantityClaimed?: number; items?: { title: string }[];
        category?: string | null; unlockAtAmount?: number | null;
      }) => ({
        id: addon.id, title: addon.title, description: addon.description || "",
        category: addon.category ?? null,
        amount: addon.amount, shippingCost: addon.shippingCost || {},
        shippingType: (addon.shippingType as AddonData["shippingType"]) || "NO_SHIPPING",
        shippingCountries: addon.shippingCountries || [], imageUrl: addon.imageUrl || null,
        estimatedDelivery: addon.estimatedDelivery
          ? new Date(addon.estimatedDelivery).toLocaleDateString("en-US", { month: "long", year: "numeric" }) : "",
        limitedQuantity: addon.quantityAvailable || null, quantityClaimed: addon.quantityClaimed || 0,
        unlockAtAmount: addon.unlockAtAmount ?? null,
        includes: (addon.items || []).map((item: { title: string }) => item.title),
      }));
      setAddons(formattedAddons);
    } catch (err) {
      console.error("Failed to fetch pledge data:", err);
      setError(err instanceof Error ? err.message : "Failed to load project data");
    } finally {
      setIsLoading(false);
    }
  }, [slug, vanityname, rewardId, modifyPledgeId]);

  useEffect(() => { fetchData(); }, [fetchData]);

  // Add-on eligibility rule: a DIGITAL main reward (shippingType
  // NO_SHIPPING) may only be paired with digital add-ons. A physical reward
  // can take any add-on (digital or physical). A custom pledge with no
  // reward selected is unrestricted.
  const rewardIsDigital = !!selectedReward && selectedReward.shippingType === "NO_SHIPPING";
  const availableAddons = useMemo(
    () => (rewardIsDigital ? addons.filter((a) => a.shippingType === "NO_SHIPPING") : addons),
    [addons, rewardIsDigital]
  );
  // How many add-ons the digital-pairing rule is hiding right now. The
  // empty state must distinguish "this project has no add-ons" from
  // "your digital tier can't take these physical add-ons" — a campaign
  // whose digital add-ons were misconfigured with a shipping type
  // otherwise shows backers a flat (and false) "no add-ons available".
  const hiddenPhysicalAddonCount = addons.length - availableAddons.length;

  // If the selection tightens to digital-only (e.g. the backer switches from
  // a physical tier to a digital one), drop any physical add-ons already
  // picked so they aren't silently carried into the charge/fulfillment.
  useEffect(() => {
    if (!rewardIsDigital) return;
    const allowed = new Set(availableAddons.map((a) => a.id));
    setSelectedAddons((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [id, qty] of Object.entries(prev)) {
        if (allowed.has(id)) next[id] = qty;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [rewardIsDigital, availableAddons]);

  // Handlers
  const handleAddonToggle = (addonId: string) => {
    // Guard: never let a physical add-on onto a digital reward.
    const addon = addons.find((a) => a.id === addonId);
    if (rewardIsDigital && addon && addon.shippingType !== "NO_SHIPPING") return;
    setSelectedAddons((prev) => {
      if (prev[addonId]) {
        const { [addonId]: _removed, ...rest } = prev;
        void _removed;
        return rest;
      }
      return { ...prev, [addonId]: 1 };
    });
  };

  const handleAddonQuantityChange = (addonId: string, delta: number) => {
    setSelectedAddons((prev) => {
      const currentQty = prev[addonId] || 0;
      const newQty = Math.max(0, currentQty + delta);
      if (newQty === 0) {
        const { [addonId]: _removed, ...rest } = prev;
        void _removed;
        return rest;
      }
      const addon = addons.find(a => a.id === addonId);
      if (addon?.limitedQuantity !== null && addon?.limitedQuantity !== undefined) {
        const availableQty = addon.limitedQuantity - addon.quantityClaimed;
        if (newQty > availableQty) return prev;
      }
      return { ...prev, [addonId]: newQty };
    });
  };

  const handleSelectReward = (reward: RewardData) => {
    setSelectedReward(reward);
    setPledgeWithoutReward(false);
    // Starting over after a declined/cancelled checkout: the stale error
    // would otherwise block pledge creation on the payment step.
    setPaymentError(null);
    setStep("addons");
  };

  const handlePledgeWithoutReward = () => {
    setPledgeWithoutReward(true);
    setSelectedReward(null);
    setSelectedAddons({});
    setStep("payment");
  };

  const handlePaymentSuccess = async () => {
    if (currentPledgeId) {
      try {
        if (isModifyMode) {
          await confirmPayment(currentPledgeId, false, true);
        } else if (isAddItemsMode) {
          await confirmPayment(currentPledgeId, true);
        } else if (whopSavesCard && whopSessionId) {
          // Whop save-card flow: WhopPaymentForm already committed the
          // pledge through /api/whop/confirm. Nothing was charged, so
          // there is no payment for /confirm to close out.
        } else if (intentType === "setup_intent" && clientSecret) {
          // DivinityCoin AoN saved-card flow: StripePaymentForm has
          // already POSTed to /confirm-dc-setup, which commits the
          // pledge. There is NO /confirm step for this flow —
          // /api/pledges/[id]/confirm rejects non-chargedImmediately
          // pledges with a 400, which surfaced as a scary "confirmation
          // failed" error on a pledge that actually went through fine.
        } else {
          await confirmPayment(currentPledgeId, false);
        }
        setStep("success");
      } catch (err) {
        console.error("Failed to confirm payment:", err);
        setPaymentError("Payment received but confirmation failed. Please refresh the page or contact support if the issue persists.");
      }
    } else {
      setStep("success");
    }
    setIsProcessing(false);
  };

  const handlePaymentError = (message: string) => {
    setPaymentError(message);
  };

  return {
    // Auth
    authStatus,
    // Navigation
    projectPath,
    // Data
    project, allRewards, selectedReward, addons: availableAddons, hiddenPhysicalAddonCount, isLoading, error,
    pledgeWithoutReward, customPledgeAmount, setCustomPledgeAmount,
    // UI
    step, setStep, selectedAddons, bonusSupport, setBonusSupport,
    shippingCountry, setShippingCountry, hasSavedAddress,
    agreedToTerms, setAgreedToTerms, isProcessing, setIsProcessing,
    isAddItemsMode, isModifyMode, originalPledgeAmount, modifyChargeAmount,
    // Stripe (dcStripePromise is used by DivinityCoin processor)
    dcStripePromise, clientSecret, setClientSecret,
    intentType, paymentError, setPaymentError, currentPledgeId,
    // PayPal
    paypalOrderId, paypalClientId, paypalMode, paypalConnectMerchantId,
    // Whop
    whopSessionId, whopPlanId, whopEnvironment, whopSavesCard,
    // DivinityCoin white-label hosted checkout (iframe on this page)
    dcCheckoutUrl, dcSessionId, dcCheckoutSurface,
    // Totals
    totalShipping, addonsShipping, total, addItemsTotal,
    // Handlers
    handleAddonToggle, handleAddonQuantityChange, handleSelectReward,
    handlePledgeWithoutReward, handlePaymentSuccess, handlePaymentError,
    // Re-exported utils
    getShippingCost,
  };
}
