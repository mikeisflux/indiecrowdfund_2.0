import { ElementType } from "react";

export interface Project {
  id: string;
  title: string;
  slug: string;
  status: string;
  prelaunchActive?: boolean;
  // Creator's vanity URL slug — needed alongside `slug` to construct
  // the public project URL (/projects/<vanityUrl>/<slug>). Returned
  // by the IndieKit list endpoint via the project's creator relation.
  vanityUrl?: string | null;
}

export interface CountBreakdown {
  label: string;
  count: number;
  percentage: number;
  color?: string;
}

export interface FulfillmentStats {
  totalBackers: number;
  fulfilledBackers: number;
  surveysCompleted: number;
  surveysPending: number;
  /** Digital-only orders already fulfilled: settled without a response. */
  surveysNotNeeded?: number;
  /** Pending surveys on digital-only orders whose files have not gone out yet. */
  digitalOnlySurveysPending?: number;
  /** Checkouts that never completed; these people are not backers. */
  failedCharges?: FailedCharge[];
  /** Why this campaign cannot take invited checkouts, or null when it can. */
  checkoutInviteBlockedReason?: string | null;
  totalRaised: number;
  addOnPurchases: number;
  postSurveyAddonRevenue: number;
  backersWithBalanceDue: number;
  backersWithAddons: number;
  totalAddonItems: number;
  addonPurchaseCount: number;
  digitalDownloads: number;
  packagesShipped: number;
  chargeStats: {
    notCharged: number;
    errored: number;
    charged: number;
    paypalCollected: number;
  };
  preOrderBackers: number;
  preOrderRevenue: number;
  returningBackers: number;
  newBackers: number;
  pledgeLevelBreakdown?: CountBreakdown[];
  surveyStatusBreakdown?: CountBreakdown[];
  shippingRegionBreakdown?: CountBreakdown[];
  paymentStatusBreakdown?: CountBreakdown[];
  // Post-campaign sales (from IndieKit survey purchases across all projects)
  postCampaignTotalRaised?: number;
  postCampaignAddonSales?: number;
  postCampaignPerProject?: { projectId: string; projectTitle: string; amount: number }[];
}

export interface FailedCharge {
  id: string;
  name: string;
  email: string;
  amount: number;
  reward: string;
  attemptedAt: string;
  reason: string;
  /** This person has a successful pledge on the campaign as well. */
  backedSince: boolean;
  /** When the creator last invited them to finish checking out. */
  invitedAt?: string | null;
  inviteExpiresAt?: string | null;
  inviteActive?: boolean;
}

export interface WorkflowStep {
  id: string;
  label: string;
  description: string;
  status: "completed" | "in_progress" | "pending" | "locked";
  icon: ElementType;
  targetTab?: string;
  actionCount?: number;
}

export interface Backer {
  id: string;
  projectId?: string;
  backerNumber?: number;
  name: string;
  email: string;
  avatar?: string;
  pledgeAmount: number;
  reward: string;
  rewardId?: string;
  rewardAmount: number;
  status: "not_pushed" | "push_errored" | "pushed" | "shipped" | "refunded" | "chargeback";
  orderLockStatus?: "UNLOCKED" | "LOCK_REQUESTED" | "LOCKED" | "DECLINED";
  chargeStatus: "not_charged" | "errored" | "charged" | "paypal_collected" | "refunded" | "chargeback";
  paymentProcessor?: "STRIPE" | "DIVINITYCOIN" | "PAYPAL";
  // True for pledges that were migrated from Mentom Payments to
  // DivinityCoin and are still awaiting the backer to re-enter their
  // card on the /dashboard/pledges/<id>/complete-with-dc page. Flips
  // back to false the moment DC's payment.succeeded webhook fires.
  needsMigrationPayment?: boolean;
  surveyCompleted: boolean;
  /** Nothing on the order ships (digital tier, digital add-ons only). */
  digitalOnly?: boolean;
  /** Digital-only and already fulfilled, so no survey is needed. */
  surveyNotNeeded?: boolean;
  /** Submitted after the creator locked orders (auto-locked on submit). */
  surveyLate?: boolean;
  addressComplete: boolean;
  /** Current tracking on the pledge, resolved to a display name and link. */
  tracking?: {
    number: string;
    carrier: string | null;
    url: string | null;
    /** "manual" = typed in by the creator; "carrier" = pulled from a shipping sync. */
    source?: "manual" | "carrier";
    addedAt?: string | null;
  } | null;
  /** When the order was marked shipped. */
  shippedAt?: string | null;
  pledgeDate?: string;
  shippingAddress?: {
    name?: string;
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    country: string;
    postalCode: string;
    phone?: string;
  };
  balance: {
    pledgeAmount: number;
    pledgeLevelAmount: number;
    addonsAmount: number;
    shippingAmount: number;
    totalCharged: number;
    balanceDue: number;
  };
  items: { name: string; quantity: number; sku?: string }[];
  addons: { id: string; name: string; quantity: number; amount: number; isModifier?: boolean }[];
  digitalDownloads: { name: string; downloaded: boolean; distributedAt?: string }[];
  activity: { date: string; action: string; details?: string }[];
  // Modifier addon assignments
  needsModifierAssignment?: boolean;
  modifierAssignments?: {
    id: string;
    rewardId: string;
    rewardTitle?: string;
    modifierAddonId: string;
    modifierAddonTitle?: string;
    /** Which copy of the upgrade this row is (0-based). */
    unitIndex?: number;
    isAutoAssigned: boolean;
    source?: string | null;
  }[];
}

export interface SurveyAddon {
  id: string;
  name: string;
  description: string;
  price: number;
  imageUrl?: string;
  available: boolean;
  quantityLimit?: number;
  purchasedCount: number;
}

export interface DistributionRule {
  id: string;
  name: string;
  condition: string;
  triggerProduct: string;
  distributeFile: string;
  requiresPayment: boolean;
  status: "not_started" | "started" | "completed";
  distributedCount: number;
  totalEligible: number;
  startedAt?: string;
}

export interface PackageGroup {
  id: string;
  name: string;
  type: "domestic" | "international" | "incomplete";
  /** Creator-defined group (deletable) vs auto-generated per reward tier. */
  custom?: boolean;
  itemCount: number;
  backerCount: number;
  status: "pending" | "processing" | "shipped";
  statusCounts: {
    notPushed: number;
    pushErrored: number;
    pushed: number;
    shipped: number;
  };
  lastSentAt?: string;
  items: {
    name: string;
    quantity: number;
    weight: { lbs: number; oz: number };
    customsValid: boolean;
    sku?: string;
    // Saved via the Edit Customs dialog (FulfillmentProduct server-side).
    customsDescription?: string | null;
    countryOfOrigin?: string | null;
    declaredValue?: number | null;
    customsCode?: string | null;
    weightOz?: number;
  }[];
  totalWeight: { lbs: number; oz: number };
}


export interface DigitalFile {
  id: string;
  name: string;
  size: string;
  type: string;
  uploadedAt: string;
  distributedTo: number;
  totalEligible: number;
  /** UPLOADING = parts still arriving (resumable); FAILED = abandoned. */
  uploadStatus?: "UPLOADING" | "READY" | "FAILED";
}

export interface EmailCampaign {
  id: string;
  title: string;
  status: "draft" | "scheduled" | "sending" | "sent";
  scheduledFor?: string;
  sentAt?: string;
  recipients: number;
  sentCount?: number;
  openCount?: number;
  clickCount?: number;
  openRate?: number;
  clickRate?: number;
}

export interface Segment {
  id: string;
  name: string;
  type: "pledge_level" | "addon" | "survey_status" | "shipping_region" | "payment_status" | "custom";
  criteria: string;
  backerCount: number;
  createdAt: string;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  type: "physical" | "digital";
  weight?: number;
  weightUnit?: string;
  dimensions?: {
    length: number;
    width: number;
    height: number;
    unit: string;
  };
  customsCode?: string;
  countryOfOrigin?: string;
  customsDescription?: string;
  status: "ready" | "no_weight" | "no_customs" | "error";
}

export interface TimelineEntry {
  id: string;
  type: "survey_reminder" | "survey_completed" | "orders_pushed" | "cards_charged" | "charge_failed" | "digital_download" | "address_updated" | "order_shipped" | "refund" | "comment";
  time: string;
  title: string;
  detail: string;
  link?: string;
  date: string;
}

export interface SurveyQuestion {
  id: string;
  type: string;
  label: string;
  required: boolean;
  helpText?: string;
  options?: string[];
}

export const STATUS_COLORS: Record<Backer["status"], string> = {
  not_pushed: "bg-gray-100 text-gray-700",
  push_errored: "bg-red-100 text-red-700",
  pushed: "bg-yellow-100 text-yellow-700",
  shipped: "bg-green-100 text-green-700",
  refunded: "bg-slate-200 text-slate-700",
  chargeback: "bg-red-100 text-red-700",
};

export const STATUS_LABELS: Record<Backer["status"], string> = {
  not_pushed: "Not Pushed",
  push_errored: "Push Errored",
  pushed: "Pushed",
  shipped: "Complete",
  refunded: "Refunded",
  chargeback: "Chargeback",
};

// Three-phase fulfillment workflow. See PHASES in ./constants.
export type FulfillmentPhase = "pre-fulfillment" | "fulfillment" | "post-fulfillment";

export type AlwaysAvailableTab =
  | "dashboard"
  | "backers"
  | "email-marketing"
  | "updates"
  | "refund-requests"
  | "settings"
  | "account"
  | "projects";

export type PreFulfillmentTab = "setup" | "surveys" | "order-lock" | "production" | "finalize" | "teaser-pages";
export type FulfillmentTab = "payments" | "shipping-charges" | "digital-delivery" | "physical-delivery";
export type PostFulfillmentTab = "reports" | "late-backers";

export type PhaseTab = PreFulfillmentTab | FulfillmentTab | PostFulfillmentTab;

export interface PhaseInfo {
  id: FulfillmentPhase;
  label: string;
  description: string;
  tabs: { id: PhaseTab; label: string; icon: string }[];
}
