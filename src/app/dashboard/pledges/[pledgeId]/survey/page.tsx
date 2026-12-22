"use client";

import { apiFetch } from "@/lib/fetch-utils";
import { toast } from "sonner";

import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { RefreshCw, Lock } from "lucide-react";
import { loadStripe, Stripe } from "@stripe/stripe-js";

import { unitKey, unitLabel } from "@/lib/surveys/item-units";
import { validateSelections } from "@/lib/fulfillment/modifiers";
import { SurveyData, SavedAddress, Step, ShippingAddressForm, ModifierSelections } from "./components/types";
import { SurveyErrorState } from "./components/SurveyErrorState";
import { SurveyLockedState } from "./components/SurveyLockedState";
import { SurveyCompletedState } from "./components/SurveyCompletedState";
import { SurveyHeader } from "./components/SurveyHeader";
import { SurveyIntroStep } from "./components/SurveyIntroStep";
import { SurveyItemsStep } from "./components/SurveyItemsStep";
import { SurveyUpgradesStep } from "./components/SurveyUpgradesStep";
import { SurveyQuestionsStep } from "./components/SurveyQuestionsStep";
import { SurveyAddonsStep } from "./components/SurveyAddonsStep";
import { SurveyAddressStep } from "./components/SurveyAddressStep";
import { SurveyReviewStep } from "./components/SurveyReviewStep";
import { SurveyPaymentStep, SurveyUpchargePayment } from "./components/SurveyPaymentStep";

export default function BackerSurveyPage() {
  const params = useParams();
  const router = useRouter();
  const pledgeId = (params?.pledgeId as string) || "";

  const [data, setData] = useState<SurveyData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [currentStep, setCurrentStep] = useState<Step>("intro");
  const [error, setError] = useState<string | null>(null);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);

  // Form state
  const [itemResponses, setItemResponses] = useState<Record<string, { variants?: Record<string, string>; customAnswers?: Record<string, string | string[]> }>>({});
  const [backerResponses, setBackerResponses] = useState<Record<string, string | string[]>>({});
  // Upgrade add-on picks: modifierAddonId -> rewardId per copy.
  const [modifierSelections, setModifierSelections] = useState<ModifierSelections>({});
  const [shippingAddress, setShippingAddress] = useState<ShippingAddressForm>({
    name: "",
    line1: "",
    line2: "",
    city: "",
    state: "",
    postalCode: "",
    country: "US",
    phone: "",
  });

  // Saved addresses from user profile
  const [savedAddresses, setSavedAddresses] = useState<SavedAddress[]>([]);

  // Addon selection state
  const [selectedAddons, setSelectedAddons] = useState<Record<string, number>>({});

  // Payment state
  const [stripePromise, setStripePromise] = useState<Promise<Stripe | null> | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [upchargePayment, setUpchargePayment] = useState<SurveyUpchargePayment | null>(null);
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const creatingPaymentRef = useRef(false);
  // Set once the server has accepted the final submit. Pressing the
  // in-page Back on the payment step and then Submit again used to re-POST
  // with submit:true, which the server rejects as "already submitted", so a
  // backer who double-checked their answers could never reach the card form.
  const submittedRef = useRef(false);
  // A backer whose survey is already in can come back just to buy add-ons:
  // only the add-ons step and the payment step run, nothing is re-submitted.
  const [addingAddons, setAddingAddons] = useState(false);

  const fetchSurvey = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetch(`/api/surveys/${pledgeId}/respond`);
      if (response.ok) {
        const surveyData = await response.json();
        setData(surveyData);
        if (Array.isArray(surveyData.modifierQuestions)) {
          const initial: ModifierSelections = {};
          for (const q of surveyData.modifierQuestions) initial[q.modifierAddonId] = [...q.selections];
          setModifierSelections(initial);
        }

        // Initialize form state from existing response
        if (surveyData.response) {
          setItemResponses(surveyData.response.itemResponses || {});
          // Default address/email type questions to "No change needed" if not yet answered
          const existingResponses = surveyData.response.backerResponses || {};
          if (surveyData.backerQuestions) {
            for (const q of surveyData.backerQuestions) {
              if ((q.displayType === "address" || q.displayType === "email") && !existingResponses[q.id]) {
                existingResponses[q.id] = "No change needed";
              }
            }
          }
          setBackerResponses(existingResponses);
          if (surveyData.response.shippingAddress) {
            setShippingAddress({
              name: surveyData.response.shippingAddress.name || "",
              line1: surveyData.response.shippingAddress.line1 || "",
              line2: surveyData.response.shippingAddress.line2 || "",
              city: surveyData.response.shippingAddress.city || "",
              state: surveyData.response.shippingAddress.state || "",
              postalCode: surveyData.response.shippingAddress.postalCode || "",
              country: surveyData.response.shippingAddress.country || "US",
              phone: surveyData.response.shippingAddress.phone || "",
            });
          }
          if (surveyData.response.selectedAddons) {
            setSelectedAddons(surveyData.response.selectedAddons);
          }
        }
      } else {
        const err = await response.json();
        setErrorStatus(response.status);
        setError(err.error || "Failed to load survey");
      }
    } catch (err) {
      console.error("Error fetching survey:", err);
      setError("Failed to load survey");
    } finally {
      setIsLoading(false);
    }
  }, [pledgeId]);

  useEffect(() => {
    fetchSurvey();
  }, [fetchSurvey]);

  // Fetch saved addresses from user profile
  const fetchSavedAddresses = useCallback(async () => {
    try {
      const response = await fetch("/api/backer/addresses");
      if (response.ok) {
        const result = await response.json();
        setSavedAddresses(result.addresses || []);
      }
    } catch (err) {
      console.error("Error fetching saved addresses:", err);
    }
  }, []);

  useEffect(() => {
    fetchSavedAddresses();
  }, [fetchSavedAddresses]);

  // Auto-fill address from default saved address when survey loads
  // Only if no address was previously saved in the survey response
  useEffect(() => {
    if (
      savedAddresses.length > 0 &&
      data &&
      !data.response.shippingAddress?.name &&
      shippingAddress.name === ""
    ) {
      const defaultAddr = savedAddresses.find((a) => a.isDefault) || savedAddresses[0];
      if (defaultAddr) {
        setShippingAddress({
          name: defaultAddr.fullName,
          line1: defaultAddr.line1,
          line2: defaultAddr.line2 || "",
          city: defaultAddr.city,
          state: defaultAddr.state,
          postalCode: defaultAddr.postalCode,
          country: defaultAddr.country,
          phone: defaultAddr.phone || "",
        });
      }
    }
  }, [savedAddresses, data, shippingAddress.name]);

  // Apply a saved address to the form
  const applySavedAddress = (addr: SavedAddress) => {
    setShippingAddress({
      name: addr.fullName,
      line1: addr.line1,
      line2: addr.line2 || "",
      city: addr.city,
      state: addr.state,
      postalCode: addr.postalCode,
      country: addr.country,
      phone: addr.phone || "",
    });
  };

  // Calculate addon totals
  const addonsTotal = Object.entries(selectedAddons).reduce((sum, [id, qty]) => {
    if (qty <= 0) return sum;
    const addon = data?.availableAddons?.find((a) => a.id === id);
    return sum + (addon?.price || 0) * qty;
  }, 0);

  const hasNewAddons = Object.values(selectedAddons).some((qty) => qty > 0);

  const saveProgress = async (submit = false): Promise<boolean> => {
    setIsSaving(true);
    setError(null);
    try {
      const response = await apiFetch(`/api/surveys/${pledgeId}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemResponses,
          backerResponses,
          modifierSelections,
          shippingAddress: showAddressStep && shippingAddress.name.trim()
            ? shippingAddress
            : null,
          submit,
        }),
      });

      if (response.ok) {
        return true;
      } else {
        const err = await response.json();
        setError(err.error || "Failed to save");
        return false;
      }
    } catch (err) {
      console.error("Error saving survey:", err);
      setError("Failed to save survey");
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  // Mirror the server-side validation in /api/surveys/[pledgeId]/respond
  // so the user sees a single inline error and we never POST a request
  // the server will only reject. Returns null when valid, or an error
  // string otherwise. Keep these checks in lockstep with the route's
  // 400 returns — adding a new server check requires a matching client
  // check here.
  const validateBeforeSubmit = (): string | null => {
    if (!data) return "Survey is still loading. Please wait.";

    if (data.survey.status === "DRAFT") {
      return "This survey hasn't been sent yet. Please wait for the creator to send it.";
    }
    if (data.survey.status === "LOCKED" && data.response.isComplete) {
      return "This survey has been locked by the creator and can no longer be edited.";
    }

    // Backer-level required questions
    for (const q of data.backerQuestions || []) {
      if (!q.isRequired) continue;
      const answer = backerResponses[q.id];
      const empty =
        answer === undefined ||
        answer === null ||
        (typeof answer === "string" && answer.trim() === "") ||
        (Array.isArray(answer) && answer.length === 0);
      if (empty) {
        return `Please answer: "${q.question}"`;
      }
    }

    // Per-item variants and required custom questions
    for (const itemQ of data.itemQuestions || []) {
     const quantity = Math.max(1, itemQ.quantity || 1);
     for (let unit = 0; unit < quantity; unit++) {
      const itemResponse = itemResponses[unitKey(itemQ.id, unit)] || {};
      const itemName = unitLabel(itemQ.itemName, unit, quantity);
      // Every variant is required server-side ("Please select a <type> for <item>")
      for (const variant of itemQ.variants) {
        // Accept EITHER the variant.id key or the variantType key — this
        // MUST match the read (SurveyItemsStep) and the server validation,
        // which both check both keys. The dropdown shows the saved value via
        // the same fallback, so checking only variantType here blocked any
        // backer whose stored selection was keyed by variant.id: they saw
        // their size selected but the submit gate insisted they hadn't
        // picked one ("I selected a T-Shirt size but it won't let me submit").
        const selected =
          itemResponse.variants?.[variant.id] ||
          itemResponse.variants?.[variant.variantType];
        if (!selected || selected.trim() === "") {
          return `Please select a ${variant.variantType} for ${itemName}.`;
        }
      }
      // Required custom questions per item
      for (const customQ of itemQ.customQuestions) {
        if (!customQ.isRequired) continue;
        const answer = itemResponse.customAnswers?.[customQ.id];
        const empty =
          answer === undefined ||
          answer === null ||
          (typeof answer === "string" && answer.trim() === "") ||
          (Array.isArray(answer) && answer.length === 0);
        if (empty) {
          return `Please answer "${customQ.question}" for ${itemName}.`;
        }
      }
     }
    }

    // Upgrade add-ons: one item per copy, mirroring validateSelections on
    // the server. Auto-applied ones (only one possible target) and ones
    // with nothing eligible pass through; the creator resolves the latter.
    for (const q of data.modifierQuestions || []) {
      if (q.auto || q.targets.length === 0) continue;
      const problem = validateSelections(q, modifierSelections[q.modifierAddonId] ?? q.selections);
      if (problem) return problem;
    }

    // Shipping address — required when survey collects addresses AND the
    // pledge requires shipping. Mirror the strict zod schema on the server.
    // A locked address (Order Lock / creator lock) is frozen server-side
    // and shown read-only; the backer can't change it, so it must never be
    // what blocks their submission.
    const addressFrozen = !!data.response.addressLocked && !!data.response.shippingAddress;
    if (showAddressStep && !addressFrozen) {
      const required: { key: keyof typeof shippingAddress; label: string }[] = [
        { key: "name", label: "Name" },
        { key: "line1", label: "Address line 1" },
        { key: "city", label: "City" },
        { key: "state", label: "State / Region" },
        { key: "postalCode", label: "Postal code" },
        { key: "country", label: "Country" },
      ];
      for (const f of required) {
        if (!shippingAddress[f.key] || shippingAddress[f.key].trim() === "") {
          return `Shipping address is incomplete: ${f.label} is required.`;
        }
      }
    }

    return null;
  };

  // Submit survey: if addons selected, submit then go to payment; otherwise submit and redirect
  const handleSubmit = async () => {
    const validationError = validateBeforeSubmit();
    if (validationError) {
      setError(validationError);
      // Scroll the inline error banner into view so the user actually sees it.
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
      return;
    }

    const alreadySubmitted = submittedRef.current || !!data?.response.isComplete;
    if (!alreadySubmitted) {
      const saved = await saveProgress(true);
      if (!saved) return;
      submittedRef.current = true;
    }

    if (hasNewAddons) {
      // Go to payment step - survey is saved, now we need to charge for addons
      setCurrentStep("payment");
    } else {
      router.push("/dashboard/backer?tab=backed");
    }
  };

  // Create payment intent for addon purchase via existing add-items API
  const createAddonPayment = useCallback(async () => {
    if (!data || !hasNewAddons || clientSecret) return;
    if (creatingPaymentRef.current) return;
    creatingPaymentRef.current = true;

    setIsProcessingPayment(true);
    setPaymentError(null);

    try {
      const addonsWithQuantity = Object.entries(selectedAddons)
        .filter(([, qty]) => qty > 0)
        .map(([id, quantity]) => ({ id, quantity }));

      const response = await apiFetch(`/api/pledges/${pledgeId}/add-items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          addons: addonsWithQuantity,
          amount: addonsTotal,
          source: "survey",
        }),
      });

      const result = await response.json();

      if (!response.ok) {
        throw new Error(result.error || "Failed to create payment");
      }

      // Saved card (DivinityCoin off-session): the API already charged the
      // card AND applied the add-ons before returning — there is no payment
      // form to render. Falling through to the Elements branch treated this
      // success as "configuration is missing", showing the backer an error
      // after their card was charged; "Try Again" then re-fired the POST and
      // charged the card a second time. Same handling as TopUpDialog.
      if (result.type === "off_session_charge" || result.ok === true) {
        toast.success("Add-ons purchased and added to your pledge!");
        setIsProcessingPayment(false);
        creatingPaymentRef.current = false;
        router.push("/dashboard/backer?tab=backed");
        return;
      }

      // Branch by payment method. Whop doesn't go through
      // Stripe Elements -- they render their own embedded checkout
      // components driven by the upchargePayment state.
      if (result.paymentMethod === "WHOP") {
        setUpchargePayment({
          paymentMethod: "WHOP",
          sessionId: result.sessionId,
          planId: result.planId,
          environment: result.environment,
          pledgeId: result.pledgeId,
        });
        setIsProcessingPayment(false);
        creatingPaymentRef.current = false;
        return;
      }


      // DC / Stripe path: load Stripe Elements
      let stripeLoaded = !!stripePromise;
      if (result.paymentMethod === "DIVINITYCOIN") {
        // Divinity Payments: must use DC's own publishable key
        if (result.publishableKey) {
          setStripePromise(loadStripe(result.publishableKey));
          stripeLoaded = true;
        } else {
          throw new Error("Divinity Payments payment configuration is missing. Please contact support.");
        }
      } else if (!stripePromise) {
        // Stripe: load platform Stripe key
        const configRes = await fetch("/api/stripe/config");
        if (!configRes.ok) {
          throw new Error("Failed to load payment configuration. Please contact support.");
        }
        const configData = await configRes.json();
        if (configData.publishableKey) {
          setStripePromise(loadStripe(configData.publishableKey));
          stripeLoaded = true;
        }
      }

      if (!stripeLoaded) {
        throw new Error("Payment system is not configured. Please contact support.");
      }

      setClientSecret(result.clientSecret);
      setUpchargePayment({
        paymentMethod: "DIVINITYCOIN",
        clientSecret: result.clientSecret,
        pledgeId: result.pledgeId || pledgeId,
      });
      setIsProcessingPayment(false);
      creatingPaymentRef.current = false;
    } catch (err) {
      setPaymentError(err instanceof Error ? err.message : "Failed to create payment");
      setIsProcessingPayment(false);
      creatingPaymentRef.current = false;
    }
  }, [data, hasNewAddons, clientSecret, selectedAddons, pledgeId, addonsTotal, stripePromise, router]);

  // Auto-create payment intent when entering payment step
  useEffect(() => {
    if (currentStep === "payment" && !clientSecret && !isProcessingPayment && !paymentError) {
      createAddonPayment();
    }
  }, [currentStep, clientSecret, isProcessingPayment, paymentError, createAddonPayment]);

  // Handle successful addon payment
  const handlePaymentSuccess = async () => {
    try {
      const response = await apiFetch(`/api/pledges/${pledgeId}/confirm-add-items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });

      if (!response.ok) {
        const err = await response.json();
        console.error("Failed to confirm add-items:", err);
        toast.error(err.error || "Payment recorded but confirmation failed. Please contact support.");
        return;
      }
    } catch (err) {
      console.error("Error confirming add-items:", err);
      toast.error("Payment recorded but confirmation failed. Please contact support.");
      return;
    }

    // Redirect to dashboard
    router.push("/dashboard/backer?tab=backed");
  };

  const handlePaymentError = (message: string) => {
    setPaymentError(message);
    setIsProcessingPayment(false);
  };

  // Whether address collection applies to this specific pledge.
  //
  // Driven by the pledge, not by a creator setting. Anything physical asks for
  // the address every time; survey.collectAddresses is no longer consulted,
  // because a creator turning it off meant we shipped against the address
  // captured at pledge time and never asked the backer to confirm it.
  //
  // Still gated on requiresShipping: a digital-only pledge has nothing to post,
  // so demanding a mailing address for a PDF would be friction for data we
  // would never use.
  const showAddressStep = data?.survey.requiresShipping;

  const getSteps = (): Step[] => {
    const steps: Step[] = ["intro"];
    if (data?.itemQuestions && data.itemQuestions.length > 0) steps.push("items");
    if (data?.modifierQuestions && data.modifierQuestions.length > 0) steps.push("upgrades");
    if (data?.backerQuestions && data.backerQuestions.length > 0) steps.push("questions");
    if (data?.availableAddons && data.availableAddons.length > 0) steps.push("addons");
    if (showAddressStep) steps.push("address");
    steps.push("review");
    // Payment step is only shown dynamically after submit if addons selected
    return steps;
  };

  const steps = getSteps();
  const currentStepIndex = currentStep === "payment" ? steps.length : steps.indexOf(currentStep);

  const nextStep = () => {
    if (addingAddons) {
      // Add-ons only: straight to payment, or back out if nothing was picked.
      if (hasNewAddons) setCurrentStep("payment");
      else setAddingAddons(false);
      return;
    }
    const nextIndex = currentStepIndex + 1;
    if (nextIndex < steps.length) {
      setCurrentStep(steps[nextIndex]);
      saveProgress(false);
    }
  };

  const prevStep = () => {
    if (currentStep === "payment") {
      // Go back from payment; the intent is recreated on the way forward.
      setCurrentStep(addingAddons ? "addons" : "review");
      setClientSecret(null);
      setPaymentError(null);
      creatingPaymentRef.current = false;
      return;
    }
    if (addingAddons) {
      setAddingAddons(false);
      return;
    }
    const prevIndex = currentStepIndex - 1;
    if (prevIndex >= 0) {
      setCurrentStep(steps[prevIndex]);
    }
  };

  // Add-ons can still be bought after submitting, until the creator locks
  // the order. Nothing else about a submitted survey changes here.
  const canAddAddons =
    !!data &&
    data.survey.status !== "LOCKED" &&
    !data.response.addressLocked &&
    !!data.availableAddons?.some((a) => !a.alreadyPurchased);

  const startAddingAddons = () => {
    setSelectedAddons({});
    setError(null);
    setAddingAddons(true);
    setCurrentStep("addons");
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <RefreshCw className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <SurveyErrorState
        error={error}
        errorStatus={errorStatus}
        pledgeId={pledgeId}
        onRetry={fetchSurvey}
      />
    );
  }

  if (!data) return null;

  // A creator lock freezes submitted answers. A backer who hasn't
  // submitted yet still gets the full form — their answers lock
  // themselves on submit — so nobody is ever shut out of giving an address.
  const isSurveyLocked = data.survey.status === "LOCKED";
  const isLateSubmission =
    data.lateSubmission ??
    (!data.response.isComplete &&
      (isSurveyLocked || data.survey.addressesLocked || data.response.addressLocked));
  // A first-time address is never locked by a creator lock (nothing was on
  // file to freeze), but an Order-Locked backer confirmed their address at
  // lock time and the survey keeps it read-only.
  const isAddressLocked = !!data.response.addressLocked && !!data.response.shippingAddress;

  // Locked and already submitted: read-only notice
  if (isSurveyLocked && data.response.isComplete) {
    return <SurveyLockedState data={data} />;
  }

  // Already submitted (but not locked): read-only summary with address
  // editing where the creator allows it. The full flow used to re-render
  // here and the final Submit bounced off the server's already-submitted
  // error.
  if (data.response.isComplete && !addingAddons) {
    return (
      <SurveyCompletedState
        data={data}
        pledgeId={pledgeId}
        onAddressSaved={fetchSurvey}
        onAddAddons={canAddAddons ? startAddingAddons : undefined}
      />
    );
  }

  return (
    // Bottom padding on small screens keeps the step's own Back/Continue row
    // clear of the floating support-chat button, which is fixed to the
    // bottom-right corner and was landing on top of "Skip Add-ons" on phones.
    <div className="max-w-2xl mx-auto space-y-6 pb-24 sm:pb-0">
      {isLateSubmission && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 flex gap-3">
          <Lock className="h-5 w-5 shrink-0 text-amber-600 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-medium">The creator has started finalizing orders — you can still respond.</p>
            <p className="mt-1 text-amber-700">
              Submit your survey now and it will lock automatically, so double-check your shipping address and selections before you finish. Once submitted, changes go through the creator.
            </p>
          </div>
        </div>
      )}
      <SurveyHeader
        data={data}
        steps={addingAddons ? ["addons"] : steps}
        currentStep={currentStep}
        currentStepIndex={addingAddons ? (currentStep === "payment" ? 1 : 0) : currentStepIndex}
      />

      {/* Error Message */}
      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-700 text-sm">
          {error}
        </div>
      )}

      {currentStep === "intro" && (
        <SurveyIntroStep data={data} onNext={nextStep} />
      )}

      {currentStep === "items" && (
        <SurveyItemsStep
          data={data}
          itemResponses={itemResponses}
          setItemResponses={setItemResponses}
          onNext={nextStep}
          onPrev={prevStep}
        />
      )}

      {currentStep === "upgrades" && data.modifierQuestions && (
        <SurveyUpgradesStep
          questions={data.modifierQuestions}
          selections={modifierSelections}
          setSelections={setModifierSelections}
          onNext={nextStep}
          onPrev={prevStep}
        />
      )}

      {currentStep === "questions" && (
        <SurveyQuestionsStep
          data={data}
          backerResponses={backerResponses}
          setBackerResponses={setBackerResponses}
          onNext={nextStep}
          onPrev={prevStep}
        />
      )}

      {currentStep === "addons" && data.availableAddons && (
        <SurveyAddonsStep
          data={data}
          selectedAddons={selectedAddons}
          setSelectedAddons={setSelectedAddons}
          addonsTotal={addonsTotal}
          hasNewAddons={hasNewAddons}
          onNext={nextStep}
          onPrev={prevStep}
        />
      )}

      {currentStep === "address" && (
        <SurveyAddressStep
          shippingAddress={shippingAddress}
          setShippingAddress={setShippingAddress}
          savedAddresses={savedAddresses}
          isAddressLocked={isAddressLocked}
          onNext={nextStep}
          onPrev={prevStep}
          onApplySavedAddress={applySavedAddress}
        />
      )}

      {currentStep === "review" && (
        <SurveyReviewStep
          data={data}
          itemResponses={itemResponses}
          modifierSelections={modifierSelections}
          backerResponses={backerResponses}
          selectedAddons={selectedAddons}
          setSelectedAddons={setSelectedAddons}
          shippingAddress={shippingAddress}
          showAddressStep={showAddressStep}
          addonsTotal={addonsTotal}
          hasNewAddons={hasNewAddons}
          isSaving={isSaving}
          onSubmit={handleSubmit}
          onPrev={prevStep}
        />
      )}

      {currentStep === "payment" && (
        <SurveyPaymentStep
          data={data}
          selectedAddons={selectedAddons}
          addonsTotal={addonsTotal}
          clientSecret={clientSecret}
          stripePromise={stripePromise}
          isProcessingPayment={isProcessingPayment}
          setIsProcessingPayment={setIsProcessingPayment}
          paymentError={paymentError}
          setPaymentError={setPaymentError}
          setClientSecret={setClientSecret}
          creatingPaymentRef={creatingPaymentRef}
          upchargePayment={upchargePayment}
          onSuccess={handlePaymentSuccess}
          onError={handlePaymentError}
          onPrev={prevStep}
        />
      )}
    </div>
  );
}
