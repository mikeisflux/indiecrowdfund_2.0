"use client";

import { apiFetch } from "@/lib/fetch-utils";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ChevronLeft,
  Package,
  Users,
  DollarSign,
  Truck,
  Check,
  Loader2,
  Bell,
  Settings,
  LayoutDashboard,
  Mail,
  FileText,
  CreditCard,
  AlertCircle,
  ClipboardCheck,
  PackageCheck,
  Download,
  Box,
  BarChart3,
  TrendingUp,
  UserCircle,
  FolderKanban,
  FormInput,
  Lock,
  ReceiptText,
  Factory,
} from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { v4 as uuidv4 } from "uuid";

// Types and constants
import type {
  Project,
  FulfillmentStats,
  WorkflowStep,
  Backer,
  PackageGroup,
  DigitalFile,
  DistributionRule,
  EmailCampaign,
  SurveyAddon,
  FulfillmentPhase,
  AlwaysAvailableTab,
  PhaseTab,
  TimelineEntry,
  Segment,
  Product,
  SurveyQuestion,
} from "./types";
import { WORKFLOW_STEPS } from "./constants";
import { SELECTED_PROJECT_KEY, useInitialProjectId } from "./constants";

// Import dialogs directly from v1
import {
  BackerDialog,
  UploadDialog,
  EmailDialog,
  AddonDialog,
  DistributionDialog,
  NPSFeedbackDialog,
} from "./components/dialogs";

// Import WhatsNextBanner from v1
import { WhatsNextBanner } from "./components/whats-next-banner";

// Import layout components
import { PhaseSelector, PHASE_ACCENT } from "./components/layout/PhaseSelector";
import { WorkflowProgress } from "./components/layout/WorkflowProgress";

// Import v1 tabs that are used directly (not merged)
import {
  BackersTab,
  UpdatesTab,
  SettingsTab,
  AccountSettingsTab,
  ProjectsTab,
  TeaserPagesTab,
  PreOrdersTab,
} from "./components/tabs";

// Import v2 merged tabs
import { DashboardTab } from "./components/tabs/DashboardTab";
import { EmailMarketingTab } from "./components/tabs/EmailMarketingTab";
import { SetupTab } from "./components/tabs/SetupTab";
import { SurveysTab } from "./components/tabs/SurveysTab";
import { FinalizeTab } from "./components/tabs/FinalizeTab";
import { ProductionTab } from "./components/tabs/production-tab";
import { OrderLockTab } from "./components/tabs/OrderLockTab";
import { PaymentsTab } from "./components/tabs/PaymentsTab";
import { ShippingChargesTab } from "./components/tabs/ShippingChargesTab";
import { DigitalDeliveryTab } from "./components/tabs/DigitalDeliveryTab";
import { PhysicalDeliveryTab } from "./components/tabs/PhysicalDeliveryTab";
import { ReportsTab } from "./components/tabs/ReportsTab";
import { RefundRequestsTab } from "./components/tabs/RefundRequestsTab";
import { HelpTipsProvider, HelpTipsToggle, HelpTooltip } from "@/components/help/help-tooltip";

// Always-available tab config
const ALWAYS_AVAILABLE_TABS: { id: AlwaysAvailableTab; label: string; icon: React.ElementType }[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
  { id: "backers", label: "Backers", icon: Users },
  { id: "email-marketing", label: "Email Marketing", icon: Mail },
  { id: "updates", label: "Updates", icon: FileText },
  { id: "refund-requests", label: "Refund Requests", icon: ReceiptText },
  { id: "settings", label: "Settings", icon: Settings },
  { id: "account", label: "Account", icon: UserCircle },
  { id: "projects", label: "Projects", icon: FolderKanban },
];

// Phase tab configs
const PRE_FULFILLMENT_TABS: { id: PhaseTab; label: string; icon: React.ElementType }[] = [
  { id: "setup", label: "Setup", icon: FormInput },
  { id: "surveys", label: "Surveys", icon: ClipboardCheck },
  { id: "order-lock", label: "Order Lock", icon: PackageCheck },
  { id: "production", label: "Production", icon: Factory },
  { id: "finalize", label: "Finalize", icon: Lock },
  { id: "teaser-pages", label: "Teaser Pages", icon: FileText },
];

const FULFILLMENT_TABS: { id: PhaseTab; label: string; icon: React.ElementType }[] = [
  { id: "payments", label: "Payments", icon: CreditCard },
  { id: "shipping-charges", label: "Shipping Charges", icon: Truck },
  { id: "digital-delivery", label: "Digital Delivery", icon: Download },
  { id: "physical-delivery", label: "Physical Delivery", icon: Box },
];

const POST_FULFILLMENT_TABS: { id: PhaseTab; label: string; icon: React.ElementType }[] = [
  { id: "reports", label: "Reports", icon: BarChart3 },
  { id: "late-backers", label: "Late Backers", icon: TrendingUp },
];

// Short hover blurbs per tab; "Show more" deep-links to the matching
// IndieKit-handbook section (?tab=<id> — ids match the handbook's).
const TAB_TIPS: Record<string, string> = {
  "dashboard": "Your home base — stats, timeline, and the What's Next banner telling you the next step.",
  "backers": "Every backer's pledge, survey status, add-ons, and shipping details in one list.",
  "email-marketing": "Send marketing campaigns, manage your subscriber list, and build segments.",
  "updates": "Post progress updates that notify all your backers.",
  "refund-requests": "Review and approve or decline backer refund requests.",
  "settings": "Shipping-carrier keys, integrations, and fulfillment preferences.",
  "account": "Your creator account, email username, and payout details.",
  "projects": "Switch between your projects and see which phase each one is in.",
  "setup": "Configure items, SKUs, and shipping options before surveys go out.",
  "surveys": "Build and send the backer survey that collects addresses and add-on picks.",
  "order-lock": "Ask backers to confirm & lock their orders early so you can charge and ship sooner.",
  "production": "Units to make by SKU, with upgrade add-ons applied to the item each backer chose, and anything still unassigned.",
  "finalize": "Close out surveys and freeze the final order list for production.",
  "teaser-pages": "Public coming-soon pages that collect interest for your next campaign.",
  "payments": "Charge cards on file — survey balances, shipping differences, and extra items.",
  "shipping-charges": "Set shipping per backer by hand — open an order, see what they bought and where it ships, and email a pay link.",
  "digital-delivery": "Upload digital files and distribute them to the backers entitled to them.",
  "physical-delivery": "Push orders to shipping carriers, print labels, and track what's shipped.",
  "printing-comics": "Order print runs and hard-copy proofs for your book.",
  "reports": "Totals, item counts, and exports for production and accounting.",
  "late-backers": "Accept late pledges after your campaign has ended.",
};
const tabHelpHref = (id: string) => `/indiekit-handbook?tab=${id}`;

// Workflow steps that freeze backer data — these require an explicit
// confirmation before running because reversing them isn't a single click.
const WORKFLOW_CONFIRM_COPY: Record<string, { title: string; body: string; cta: string }> = {
  lock_orders: {
    title: "Lock all orders?",
    body: "This finalizes every backer's reward and add-on selections so they can no longer change their order. Only do this once your survey window has closed.",
    cta: "Lock Orders",
  },
  lock_addresses: {
    title: "Lock all shipping addresses?",
    body: "This finalizes every backer's shipping address so they can no longer update where their rewards are sent. Do this just before you push orders to fulfillment.",
    cta: "Lock Addresses",
  },
};

export default function IndieKitPage() {
  const searchParams = useSearchParams();
  const initialProjectId = useInitialProjectId();
  // Navigation state
  const [activeSection, setActiveSection] = useState<"always" | "phase">("always");
  const [activeAlwaysTab, setActiveAlwaysTab] = useState<AlwaysAvailableTab>("dashboard");
  const [activePhase, setActivePhase] = useState<FulfillmentPhase>("pre-fulfillment");
  const [activePhaseTab, setActivePhaseTab] = useState<PhaseTab>("setup");

  // Data state - same as v1
  const [loading, setLoading] = useState(true);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [isInitialized, setIsInitialized] = useState(false);
  const [stats, setStats] = useState<FulfillmentStats | null>(null);
  const [workflowSteps, setWorkflowSteps] = useState<WorkflowStep[]>(WORKFLOW_STEPS);
  const [backers, setBackers] = useState<Backer[]>([]);
  const [packageGroups, setPackageGroups] = useState<PackageGroup[]>([]);
  const [digitalFiles, setDigitalFiles] = useState<DigitalFile[]>([]);
  const [distributionRules, setDistributionRules] = useState<DistributionRule[]>([]);
  const [emailCampaigns, setEmailCampaigns] = useState<EmailCampaign[]>([]);
  const [emailMemberCount, setEmailMemberCount] = useState<number>(0);
  const [userEmail, setUserEmail] = useState<string>("");
  const [surveyAddons, setSurveyAddons] = useState<SurveyAddon[]>([]);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [rewards, setRewards] = useState<{ id: string; name: string; amount: number }[]>([]);
  const [addons, setAddons] = useState<{ id: string; name: string; price: number }[]>([]);
  const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
  const [surveyQuestions, setSurveyQuestions] = useState<SurveyQuestion[]>([]);
  const [userRole, setUserRole] = useState<string>("USER");
  const [hasApprovedProject, setHasApprovedProject] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  // Lifted out of the Backers tab so "see who's left" links elsewhere can
  // open the list already filtered to pending surveys.
  const [backersSurveyFilter, setBackersSurveyFilter] = useState<string>("all");
  const [selectedBackers, setSelectedBackers] = useState<string[]>([]);
  const [packageGroupFilter, setPackageGroupFilter] = useState<string>("all");
  const [workflowActionLoading, setWorkflowActionLoading] = useState<string | null>(null);
  const [backersPage, setBackersPage] = useState(1);
  const [backersTotalPages, setBackersTotalPages] = useState(1);
  const [backersTotalCount, setBackersTotalCount] = useState(0);

  // Dialog state
  const [isBackerDialogOpen, setIsBackerDialogOpen] = useState(false);
  const [selectedBacker, setSelectedBacker] = useState<Backer | null>(null);
  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false);
  const [isEmailDialogOpen, setIsEmailDialogOpen] = useState(false);
  const [emailTemplate, setEmailTemplate] = useState<{ subject?: string; body?: string; name?: string } | null>(null);
  const [isAddonDialogOpen, setIsAddonDialogOpen] = useState(false);
  const [editingAddon, setEditingAddon] = useState<SurveyAddon | null>(null);
  const [isDistributionDialogOpen, setIsDistributionDialogOpen] = useState(false);
  const [isNPSDialogOpen, setIsNPSDialogOpen] = useState(false);
  const [confirmStepId, setConfirmStepId] = useState<string | null>(null);

  // Computed
  const hasActiveCampaign = projects.some(p =>
    ["ACTIVE", "FUNDED", "COMPLETED", "FULFILLING", "LIVE"].includes(p.status) ||
    p.prelaunchActive === true
  ) || backers.length > 0;

  // Email access is locked unless creator has an approved prelaunch page or campaign (super admins always have access)
  const emailAccessLocked = userRole !== "SUPER_ADMIN" && !hasApprovedProject;

  const fulfillmentPercent = stats ? (stats.fulfilledBackers / stats.totalBackers) * 100 : 0;

  // Debounce search query to avoid filtering on every keystroke
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearchQuery(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Refunded / charged-back backers stay visible in the Backers tab with a
  // label, but they are no longer orders: every fulfilment, lock, count and
  // workflow view gets only the active set.
  const activeBackers = useMemo(
    () => backers.filter((b) => b.status !== "refunded" && b.status !== "chargeback"),
    [backers]
  );

  const filteredBackers = useMemo(() => {
    const query = debouncedSearchQuery.toLowerCase();
    return backers.filter((backer) => {
      const matchesSearch = !query ||
        backer.name.toLowerCase().includes(query) ||
        backer.email.toLowerCase().includes(query);
      const matchesStatus = statusFilter === "all" || backer.status === statusFilter;
      return matchesSearch && matchesStatus;
    });
  }, [backers, debouncedSearchQuery, statusFilter]);

  // Data fetching - same as v1
  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const params = new URLSearchParams();
      if (selectedProjectId) params.set("projectId", selectedProjectId);
      // Pull every backer for the project. The Backers tab filters,
      // bulk-acts, segments, and exports — all of which need the full
      // set in memory. Server-side pagination here was the root cause
      // of the "filter by foil addon shows 1 of 6 backers" bug: the
      // missing 5 sat on pages the client never fetched.
      params.set("backersLimit", "0");

      const res = await fetch(`/api/creator/indiekit?${params}`);
      if (!res.ok) {
        if (res.status === 401) {
          window.location.href = "/login";
          return;
        }
        throw new Error("Failed to fetch IndieKit data");
      }

      const data = await res.json();
      setProjects(data.projects || []);
      setStats(data.stats || null);
      setBackers(data.backers || []);
      if (data.backersPagination) {
        setBackersTotalPages(data.backersPagination.totalPages);
        setBackersTotalCount(data.backersPagination.total);
      }
      setPackageGroups(data.packageGroups || []);
      setDigitalFiles(data.digitalFiles || []);
      setDistributionRules(data.distributionRules || []);
      setEmailCampaigns(data.emailCampaigns || []);
      setEmailMemberCount(data.emailMemberCount || 0);
      setUserEmail(data.userEmail || "");
      setSegments(data.segments || []);
      setProducts(data.products || []);
      setRewards(data.rewards || []);
      setAddons(data.addons || []);
      setSurveyAddons(data.surveyAddons || []);
      setTimeline(data.timeline || []);
      setSurveyQuestions(data.surveyQuestions || []);
      setUserRole(data.userRole || "USER");
      setHasApprovedProject(data.hasApprovedProject ?? false);

      if (!selectedProjectId && data.projects?.length > 0) {
        const savedProjectId = localStorage.getItem(SELECTED_PROJECT_KEY);
        if (savedProjectId && data.projects.some((p: Project) => p.id === savedProjectId)) {
          setSelectedProjectId(savedProjectId);
        } else {
          setSelectedProjectId(data.projects[0].id);
          localStorage.setItem(SELECTED_PROJECT_KEY, data.projects[0].id);
        }
      }

      if (data.workflowState) {
        setWorkflowSteps(data.workflowState);
      }
    } catch (error) {
      console.error("IndieKit fetch error:", error);
      toast.error("Failed to load IndieKit data. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [selectedProjectId, backersPage]);

  // Priority: prop from parent (when embedded) > URL param > localStorage.
  // Applied only when the parent's project or the URL's project actually
  // changes — never in response to the creator's own dropdown choice, which
  // must not be overridden by a stale ?project= in the address bar.
  const appliedSourceRef = useRef<string | null>(null);
  useEffect(() => {
    const urlProject = searchParams?.get("project") || null;
    const source = initialProjectId || urlProject || null;
    if (source !== appliedSourceRef.current) {
      appliedSourceRef.current = source;
      const savedProjectId = source || localStorage.getItem(SELECTED_PROJECT_KEY);
      if (savedProjectId) {
        setSelectedProjectId(savedProjectId);
        localStorage.setItem(SELECTED_PROJECT_KEY, savedProjectId);
      }
    } else if (!isInitialized) {
      const savedProjectId = localStorage.getItem(SELECTED_PROJECT_KEY);
      if (savedProjectId) setSelectedProjectId(savedProjectId);
    }
    setIsInitialized(true);
  }, [searchParams, initialProjectId, isInitialized]);

  const selectProject = useCallback((projectId: string) => {
    setSelectedProjectId(projectId);
    localStorage.setItem(SELECTED_PROJECT_KEY, projectId);
    if (!initialProjectId && typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("project", projectId);
      appliedSourceRef.current = projectId;
      window.history.replaceState(window.history.state, "", url.toString());
    }
  }, [initialProjectId]);

  useEffect(() => {
    if (isInitialized) {
      fetchData();
    }
  }, [fetchData, isInitialized]);

  // Deep-link handler: ?phase=<tabId> opens a phase tab directly.
  //
  // Added so /dashboard/projects/[id]/survey — the standalone survey builder
  // this replaced — can forward anyone holding the old URL straight to the
  // Surveys tab rather than dropping them on the IndieKit landing view and
  // leaving them to find it.
  // A phase tab only renders when its phase is also selected, so both are set.
  const handledPhaseDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const target = searchParams?.get("phase");
    if (!target) return;
    if (handledPhaseDeepLinkRef.current === target) return;

    const owner: [FulfillmentPhase, { id: PhaseTab }[]][] = [
      ["pre-fulfillment", PRE_FULFILLMENT_TABS],
      ["fulfillment", FULFILLMENT_TABS],
      ["post-fulfillment", POST_FULFILLMENT_TABS],
    ];
    const match = owner.find(([, tabs]) => tabs.some((t) => t.id === target));
    if (!match) return;

    handledPhaseDeepLinkRef.current = target;
    setActiveSection("phase");
    setActivePhase(match[0]);
    setActivePhaseTab(target as PhaseTab);
  }, [searchParams]);

  // Deep-link handler: ?tab=<name>. Several flows link here with ?tab=
  // (the email editor's back/after-send links, the Shopify install
  // redirect, overview fallbacks) and the param used to be ignored —
  // everyone landed on the default view.
  const handledTabDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const target = searchParams?.get("tab");
    if (!target) return;
    if (handledTabDeepLinkRef.current === target) return;

    const alwaysMap: Record<string, AlwaysAvailableTab> = {
      emails: "email-marketing",
      "email-marketing": "email-marketing",
      backers: "backers",
      updates: "updates",
      settings: "settings",
      projects: "projects",
    };
    const phaseMap: Record<string, PhaseTab> = {
      packages: "physical-delivery",
      "physical-delivery": "physical-delivery",
      timeline: "reports",
      reports: "reports",
      surveys: "surveys",
    };
    if (alwaysMap[target]) {
      handledTabDeepLinkRef.current = target;
      setActiveSection("always");
      setActiveAlwaysTab(alwaysMap[target]);
    } else if (phaseMap[target]) {
      handledTabDeepLinkRef.current = target;
      const owner: [FulfillmentPhase, { id: PhaseTab }[]][] = [
        ["pre-fulfillment", PRE_FULFILLMENT_TABS],
        ["fulfillment", FULFILLMENT_TABS],
        ["post-fulfillment", POST_FULFILLMENT_TABS],
      ];
      const match = owner.find(([, tabs]) => tabs.some((t) => t.id === phaseMap[target]));
      if (match) setActivePhase(match[0]);
      setActiveSection("phase");
      setActivePhaseTab(phaseMap[target]);
    }
  }, [searchParams]);

  // Deep-link handler: ?backer=<pledgeId> auto-opens the BackerDialog
  // for that specific pledge once backers have loaded. Used by the
  // messaging "click a transaction" flow. Fires once per pledgeId so a
  // refresh of `backers` (caused by paging / filtering) doesn't keep
  // re-opening the dialog after the user has closed it.
  const handledBackerDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    const target = searchParams?.get("backer");
    if (!target) return;
    if (handledBackerDeepLinkRef.current === target) return;
    if (backers.length === 0) return;
    const match = backers.find((b) => b.id === target);
    if (match) {
      handledBackerDeepLinkRef.current = target;
      setActiveAlwaysTab("backers");
      setSelectedBacker(match);
      setIsBackerDialogOpen(true);
    }
  }, [backers, searchParams]);

  // Runs a workflow action against the API. Confirmation (when required) is
  // handled by handleWorkflowAction before this is reached.
  const executeWorkflowAction = async (stepId: string) => {
    if (!selectedProjectId) return;

    const actionMap: Record<string, { action: string; successMsg: string; errorMsg: string }> = {
      lock_orders: { action: "lock_orders", successMsg: "Orders locked successfully", errorMsg: "Failed to lock orders" },
      lock_addresses: { action: "lock_addresses", successMsg: "Addresses locked successfully", errorMsg: "Failed to lock addresses" },
      start_shipping: { action: "push_to_fulfillment", successMsg: "Orders pushed to fulfillment", errorMsg: "Failed to push orders" },
      shipped: { action: "mark_shipped", successMsg: "Orders marked as shipped", errorMsg: "Failed to mark orders as shipped" },
    };

    const actionConfig = actionMap[stepId];
    if (!actionConfig) return;

    const pledgeIds = activeBackers.map(b => b.id);
    if (pledgeIds.length === 0) {
      toast.info("No backers to process");
      return;
    }

    setWorkflowActionLoading(stepId);
    try {
      const res = await apiFetch("/api/creator/indiekit/backers", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({ action: actionConfig.action, pledgeIds, projectId: selectedProjectId }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || actionConfig.errorMsg);

      toast.success(`${actionConfig.successMsg} (${data.results?.success || pledgeIds.length} backers)`);
      fetchData();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : actionConfig.errorMsg);
    } finally {
      setWorkflowActionLoading(null);
    }
  };

  // Workflow action handler - dispatches based on the step.
  const handleWorkflowAction = async (stepId: string) => {
    if (!selectedProjectId || workflowActionLoading) return;

    if (stepId === "surveys") {
      setActiveSection("always");
      setActiveAlwaysTab("email-marketing");
      return;
    }

    // Lock steps freeze backer data — confirm before running.
    if (WORKFLOW_CONFIRM_COPY[stepId]) {
      setConfirmStepId(stepId);
      return;
    }

    await executeWorkflowAction(stepId);
  };

  // Backer handlers
  const toggleBackerSelection = (backerId: string) => {
    setSelectedBackers((prev) => prev.includes(backerId) ? prev.filter((id) => id !== backerId) : [...prev, backerId]);
  };

  const selectAllBackers = () => {
    if (selectedBackers.length === filteredBackers.length) {
      setSelectedBackers([]);
    } else {
      setSelectedBackers(filteredBackers.map((b) => b.id));
    }
  };

  const openBackerDetail = (backer: Backer) => {
    setSelectedBacker(backer);
    setIsBackerDialogOpen(true);
  };

  // Handle navigating from the workflow sidebar
  const handleNavigateFromWorkflow = (tab: string) => {
    // Map v1 tab names to v2 navigation
    const mapping: Record<string, { section: "always" | "phase"; alwaysTab?: AlwaysAvailableTab; phase?: FulfillmentPhase; phaseTab?: PhaseTab }> = {
      emails: { section: "always", alwaysTab: "email-marketing" },
      backers: { section: "always", alwaysTab: "backers" },
      packages: { section: "phase", phase: "fulfillment", phaseTab: "physical-delivery" },
    };

    const target = mapping[tab];
    if (target) {
      setActiveSection(target.section);
      if (target.section === "always" && target.alwaysTab) {
        setActiveAlwaysTab(target.alwaysTab);
      } else if (target.section === "phase" && target.phase && target.phaseTab) {
        setActivePhase(target.phase);
        setActivePhaseTab(target.phaseTab);
      }
    }
  };

  // Open the Backers list filtered to surveys still outstanding.
  const handleViewPendingSurveys = (digitalOnly = false) => {
    setStatusFilter("all");
    setSearchQuery("");
    setBackersSurveyFilter(digitalOnly ? "pending_digital" : "pending");
    setActiveSection("always");
    setActiveAlwaysTab("backers");
  };

  // Phase tab selection
  const handleSelectPhaseTab = (tab: PhaseTab) => {
    setActiveSection("phase");
    setActivePhaseTab(tab);
  };

  const handleSelectAlwaysTab = (tab: AlwaysAvailableTab) => {
    setActiveSection("always");
    setActiveAlwaysTab(tab);
  };

  // Get current phase tabs
  const currentPhaseTabs = activePhase === "pre-fulfillment" ? PRE_FULFILLMENT_TABS
    : activePhase === "fulfillment" ? FULFILLMENT_TABS
    : POST_FULFILLMENT_TABS;

  // Set default phase tab when phase changes
  const handlePhaseChange = (phase: FulfillmentPhase) => {
    setActivePhase(phase);
    setActiveSection("phase");
    const tabs = phase === "pre-fulfillment" ? PRE_FULFILLMENT_TABS
      : phase === "fulfillment" ? FULFILLMENT_TABS
      : POST_FULFILLMENT_TABS;
    setActivePhaseTab(tabs[0].id);
  };

  if (loading && !stats) {
    return (
      <div className="flex min-h-screen items-center justify-center" role="status" aria-label="Loading IndieKit">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-primary" aria-hidden="true" />
          <p className="text-muted-foreground">Loading IndieKit...</p>
        </div>
      </div>
    );
  }

  return (
    <HelpTipsProvider surface="indiekit">
    <div className="min-h-screen bg-gradient-to-br from-background via-background to-teal-500/5 relative overflow-hidden">
      {/* Floating Orbs */}
      <div className="floating-orb w-96 h-96 bg-teal-500/10 -top-48 -right-48" style={{ animationDelay: "0s" }} />
      <div className="floating-orb w-80 h-80 bg-primary/10 top-1/2 -left-40" style={{ animationDelay: "2s" }} />
      <div className="floating-orb w-64 h-64 bg-purple-500/10 bottom-20 right-1/3" style={{ animationDelay: "4s" }} />

      {/* Header */}
      <header className="sticky top-0 z-50 border-b bg-background/80 backdrop-blur-xl">
        <div className="container flex h-16 items-center justify-between">
          <div className="flex items-center gap-2 sm:gap-4">
            <Link href={`/dashboard?project=${selectedProjectId}`} className="flex items-center gap-2 text-muted-foreground hover:text-foreground">
              <ChevronLeft className="h-4 w-4" />
              <span className="hidden sm:inline">Dashboard</span>
            </Link>
            <div className="hidden sm:block h-6 w-px bg-border" />
            <div className="flex items-center gap-2">
              <Package className="h-5 w-5 text-teal-600" />
              <h1 className="text-base sm:text-lg font-semibold">IndieKit</h1>
              <Badge className="bg-gradient-to-r from-teal-500 to-emerald-500 text-white border-0 text-xs">2.0</Badge>
            </div>
          </div>
          <div className="flex items-center gap-2 sm:gap-4">
            <Select value={selectedProjectId} onValueChange={selectProject}>
              <SelectTrigger className="w-[140px] sm:w-[180px]">
                <SelectValue placeholder="Select project" />
              </SelectTrigger>
              <SelectContent>
                {projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>{p.title}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="ghost" size="icon" className="hidden sm:flex" onClick={() => setIsNPSDialogOpen(true)} aria-label="Give feedback" title="Give feedback">
              <Bell className="h-5 w-5" />
            </Button>
            <Button variant="ghost" size="icon" className="hidden sm:flex" onClick={() => handleSelectAlwaysTab("settings")} aria-label="Settings" title="Settings">
              <Settings className="h-5 w-5" />
            </Button>
          </div>
        </div>
      </header>

      <div className="container py-6">
        <div className="grid gap-6 lg:grid-cols-4">
          {/* Left Sidebar - Workflow Progress */}
          <div className="lg:col-span-1">
            <WorkflowProgress
              workflowSteps={workflowSteps}
              stats={stats}
              backers={activeBackers}
              workflowActionLoading={workflowActionLoading}
              onWorkflowAction={handleWorkflowAction}
              onNavigateToTab={handleNavigateFromWorkflow}
              onViewPendingSurveys={() => handleViewPendingSurveys(false)}
              onGiveFeedback={() => setIsNPSDialogOpen(true)}
            />
          </div>

          {/* Main Content */}
          <div className="lg:col-span-3">
            {/* Stats Overview Cards */}
            <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-4 mb-6">
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-2">
                    <DollarSign className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">Total Raised</span>
                  </div>
                  <p className="text-2xl font-bold mt-1">${(stats?.totalRaised || 0).toLocaleString()}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">Total Backers</span>
                  </div>
                  <p className="text-2xl font-bold mt-1">{stats?.totalBackers || 0}</p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-2">
                    <Package className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">Add-on Sales</span>
                  </div>
                  {/* Everything backers bought as add-ons, at checkout or in
                      the survey. This tile used to show only unpaid balances
                      from order edits, so it read $0 on campaigns with
                      thousands in add-ons. */}
                  <p className="text-2xl font-bold mt-1">${(stats?.addOnPurchases || 0).toLocaleString()}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {stats?.totalAddonItems || 0} item{(stats?.totalAddonItems || 0) === 1 ? "" : "s"} · {stats?.backersWithAddons || 0} backer{(stats?.backersWithAddons || 0) === 1 ? "" : "s"}
                    {(stats?.postSurveyAddonRevenue || 0) > 0 ? ` · $${(stats?.postSurveyAddonRevenue || 0).toLocaleString()} still owed` : ""}
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-2">
                    <Truck className="h-4 w-4 text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">Shipped</span>
                  </div>
                  <p className="text-2xl font-bold mt-1">{stats?.packagesShipped || 0}</p>
                </CardContent>
              </Card>
            </div>

            {/* What's Next Banner - shown when fulfillment is nearly complete */}
            {fulfillmentPercent >= 95 && (
              <div className="mb-6">
                <WhatsNextBanner
                  upcomingProjectsCount={projects.filter(p => p.prelaunchActive || p.status === "DRAFT" || p.status === "APPROVED").length}
                  onTellUsClick={() => window.location.href = "/projects/new"}
                  onViewProjects={() => handleSelectAlwaysTab("projects")}
                />
              </div>
            )}

            {/* Always Available Navigation Bar */}
            {/* Indigo identity, distinct from the phase rows below it. The
                three navigation rows were all bg-muted with
                text-muted-foreground labels, so they stacked into one grey
                block and it took a moment to work out which level you were
                operating at. Each row now has its own colour, and the labels
                are near-full-strength foreground rather than muted — these are
                the primary controls on the page, not secondary text. */}
            <div className="mb-4 flex flex-wrap items-center gap-1 p-2 rounded-xl bg-indigo-50/80 border border-indigo-200 dark:bg-indigo-950/20 dark:border-indigo-900/50">
              {ALWAYS_AVAILABLE_TABS.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeSection === "always" && activeAlwaysTab === tab.id;
                return (
                  <HelpTooltip key={tab.id} tip={TAB_TIPS[tab.id] || tab.label} href={tabHelpHref(tab.id)}>
                    <button
                      onClick={() => handleSelectAlwaysTab(tab.id)}
                      className={cn(
                        "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm transition-colors",
                        isActive
                          ? "bg-white text-indigo-900 font-semibold shadow-sm border border-indigo-300 dark:bg-indigo-950/60 dark:text-indigo-100 dark:border-indigo-700"
                          : "text-indigo-900/75 font-medium hover:bg-white/70 hover:text-indigo-900 border border-transparent dark:text-indigo-200/75 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-100"
                      )}
                    >
                      <Icon className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
                      <span className="hidden sm:inline">{tab.label}</span>
                    </button>
                  </HelpTooltip>
                );
              })}
              <HelpTipsToggle className="ml-auto pl-2" />
            </div>

            {/* Phase Selector & Phase Tabs */}
            <div className="mb-4 space-y-3">
              <PhaseSelector activePhase={activePhase} onPhaseChange={handlePhaseChange} isPhaseActive={activeSection === "phase"} />

              {/* Phase Sub-tabs, tinted to match the selected phase above —
                  amber for Pre-Fulfillment, teal for Fulfillment, purple for
                  Post-Fulfillment — so the row visibly belongs to that phase
                  rather than floating as a third anonymous grey bar. */}
              <div
                className={cn(
                  "flex gap-1 p-1.5 rounded-lg border",
                  PHASE_ACCENT[activePhase].rowBg
                )}
              >
                {currentPhaseTabs.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeSection === "phase" && activePhaseTab === tab.id;
                  return (
                    <HelpTooltip key={tab.id} tip={TAB_TIPS[tab.id] || tab.label} href={tabHelpHref(tab.id)}>
                      <button
                        onClick={() => handleSelectPhaseTab(tab.id)}
                        className={cn(
                          "flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm transition-colors flex-1 justify-center border",
                          isActive
                            ? cn("shadow-sm font-semibold", PHASE_ACCENT[activePhase].tabActive)
                            : cn("font-medium border-transparent", PHASE_ACCENT[activePhase].tabIdle)
                        )}
                      >
                        <Icon className={cn("h-4 w-4", PHASE_ACCENT[activePhase].icon)} />
                        {tab.label}
                      </button>
                    </HelpTooltip>
                  );
                })}
              </div>
            </div>

            {/* Tab Content */}
            <div className="mt-6">
              {/* Always Available Tabs */}
              {activeSection === "always" && activeAlwaysTab === "dashboard" && (
                <DashboardTab
                  stats={stats}
                  backers={activeBackers}
                  timeline={timeline}
                  projectId={selectedProjectId}
                  onViewPendingSurveys={handleViewPendingSurveys}
                  onRefresh={fetchData}
                  onSwitchTab={(tab) => {
                    // Map v1 tab switches to v2
                    const alwaysMapping: Record<string, AlwaysAvailableTab> = {
                      backers: "backers",
                      emails: "email-marketing",
                      updates: "updates",
                      settings: "settings",
                    };
                    // v1 phase-scoped tabs live under Fulfillment /
                    // Reports in v2 ("Start Shipping", "View Report",
                    // Recent Activity "View All" were dead without these).
                    const phaseMapping: Record<string, PhaseTab> = {
                      packages: "physical-delivery",
                      timeline: "reports",
                    };
                    if (alwaysMapping[tab]) {
                      handleSelectAlwaysTab(alwaysMapping[tab]);
                    } else if (phaseMapping[tab]) {
                      handleSelectPhaseTab(phaseMapping[tab]);
                    }
                  }}
                />
              )}

              {activeSection === "always" && activeAlwaysTab === "backers" && (
                <BackersTab
                  backers={backers}
                  searchQuery={searchQuery}
                  onSearchChange={setSearchQuery}
                  statusFilter={statusFilter}
                  onStatusFilterChange={setStatusFilter}
                  surveyFilter={backersSurveyFilter}
                  onSurveyFilterChange={setBackersSurveyFilter}
                  selectedBackers={selectedBackers}
                  onToggleBackerSelection={toggleBackerSelection}
                  onSelectAllBackers={selectAllBackers}
                  onOpenBackerDetail={openBackerDetail}
                  hasActiveCampaign={hasActiveCampaign}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                  currentPage={backersPage}
                  totalPages={backersTotalPages}
                  totalCount={backersTotalCount}
                  onPageChange={setBackersPage}
                />
              )}

              {activeSection === "always" && activeAlwaysTab === "email-marketing" && (
                <EmailMarketingTab
                  emailCampaigns={emailCampaigns}
                  onOpenEmailDialog={(template) => {
                    setEmailTemplate(template || null);
                    setIsEmailDialogOpen(true);
                  }}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                  segments={segments}
                  hasActiveCampaign={hasActiveCampaign}
                  emailAccessLocked={emailAccessLocked}
                />
              )}

              {activeSection === "always" && activeAlwaysTab === "updates" && (
                <UpdatesTab
                  projectId={selectedProjectId}
                  projectName={projects.find(p => p.id === selectedProjectId)?.title}
                  hasActiveCampaign={hasActiveCampaign}
                />
              )}

              {activeSection === "always" && activeAlwaysTab === "settings" && (
                <SettingsTab projectId={selectedProjectId} onRefresh={fetchData} />
              )}

              {activeSection === "always" && activeAlwaysTab === "account" && (
                <AccountSettingsTab userEmail={userEmail} />
              )}

              {activeSection === "always" && activeAlwaysTab === "refund-requests" && (
                <RefundRequestsTab projectId={selectedProjectId} />
              )}

              {activeSection === "always" && activeAlwaysTab === "projects" && (
                <ProjectsTab
                  projects={projects}
                  hasActiveCampaign={hasActiveCampaign}
                  selectedProjectId={selectedProjectId}
                  onSelectProject={selectProject}
                />
              )}

              {/* Pre-Fulfillment Phase Tabs */}
              {activeSection === "phase" && activePhaseTab === "setup" && (
                <SetupTab
                  products={products}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "surveys" && (
                <SurveysTab
                  emailCampaigns={emailCampaigns}
                  onOpenEmailDialog={(template) => {
                    setEmailTemplate(template || null);
                    setIsEmailDialogOpen(true);
                  }}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                  surveyQuestions={surveyQuestions}
                  stats={stats}
                  backers={activeBackers}
                  surveyAddons={surveyAddons}
                  onOpenAddonDialog={() => setIsAddonDialogOpen(true)}
                  onEditAddon={(addon) => {
                    setEditingAddon(addon);
                    setIsAddonDialogOpen(true);
                  }}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "order-lock" && (
                <OrderLockTab
                  projectId={selectedProjectId}
                  backers={activeBackers}
                  onOpenBackerDetail={openBackerDetail}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "production" && (
                <ProductionTab projectId={selectedProjectId} />
              )}

              {activeSection === "phase" && activePhaseTab === "finalize" && (
                <FinalizeTab
                  stats={stats}
                  backers={activeBackers}
                  workflowActionLoading={workflowActionLoading}
                  onWorkflowAction={handleWorkflowAction}
                />
              )}

              {/* Fulfillment Phase Tabs */}
              {activeSection === "phase" && activePhaseTab === "payments" && (
                <PaymentsTab
                  stats={stats}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "shipping-charges" && (
                <ShippingChargesTab projectId={selectedProjectId} />
              )}

              {activeSection === "phase" && activePhaseTab === "digital-delivery" && (
                <DigitalDeliveryTab
                  stats={stats}
                  digitalFiles={digitalFiles}
                  distributionRules={distributionRules}
                  onOpenUploadDialog={() => setIsUploadDialogOpen(true)}
                  onOpenDistributionDialog={() => setIsDistributionDialogOpen(true)}
                  projectId={selectedProjectId}
                  onRefresh={fetchData}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "physical-delivery" && (
                <PhysicalDeliveryTab
                  packageGroups={packageGroups}
                  packageGroupFilter={packageGroupFilter}
                  onPackageGroupFilterChange={setPackageGroupFilter}
                  hasActiveCampaign={hasActiveCampaign}
                  projectId={selectedProjectId}
                  rewards={rewards}
                  onRefresh={fetchData}
                />
              )}

              {/* Post-Fulfillment Phase Tabs */}
              {activeSection === "phase" && activePhaseTab === "reports" && (
                <ReportsTab
                  timeline={timeline}
                  projectId={selectedProjectId}
                  stats={stats}
                />
              )}

              {activeSection === "phase" && activePhaseTab === "teaser-pages" && (
                <TeaserPagesTab hasActiveCampaign={hasActiveCampaign} projectId={selectedProjectId} />
              )}

              {activeSection === "phase" && activePhaseTab === "late-backers" && (
                <PreOrdersTab stats={stats} hasActiveCampaign={hasActiveCampaign} projectId={selectedProjectId} />
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Dialogs - reused from v1 */}
      {/* key forces a clean remount whenever the active backer changes so
          internal state (active tab, pending modifier assignments, edit
          flags, fetched survey data) can't leak from a previous backer's
          dialog session into this one. */}
      <BackerDialog
        key={selectedBacker?.id ?? "empty"}
        open={isBackerDialogOpen}
        onOpenChange={setIsBackerDialogOpen}
        backer={selectedBacker}
        projectSlug={projects.find(p => p.id === selectedBacker?.projectId)?.slug}
        projectTitle={projects.find(p => p.id === selectedBacker?.projectId)?.title}
        onRefresh={fetchData}
      />

      <UploadDialog
        open={isUploadDialogOpen}
        onOpenChange={setIsUploadDialogOpen}
        projectId={selectedProjectId}
        onUploaded={() => fetchData()}
      />

      <EmailDialog
        open={isEmailDialogOpen}
        onOpenChange={(open) => {
          setIsEmailDialogOpen(open);
          if (!open) setEmailTemplate(null);
        }}
        projects={projects}
        selectedProjectId={selectedProjectId}
        memberCount={emailMemberCount}
        userEmail={userEmail}
        onImportComplete={() => fetchData()}
        initialTemplate={emailTemplate}
      />

      <AddonDialog
        open={isAddonDialogOpen}
        onOpenChange={(open) => {
          setIsAddonDialogOpen(open);
          if (!open) setEditingAddon(null);
        }}
        editingAddon={editingAddon}
        projectId={selectedProjectId}
        onSave={() => {
          fetchData();
          setIsAddonDialogOpen(false);
          setEditingAddon(null);
        }}
      />

      <DistributionDialog
        open={isDistributionDialogOpen}
        onOpenChange={setIsDistributionDialogOpen}
        digitalFiles={digitalFiles}
        projectId={selectedProjectId}
        rewards={rewards}
        addons={addons}
        onCreated={() => fetchData()}
      />

      <NPSFeedbackDialog
        open={isNPSDialogOpen}
        onOpenChange={setIsNPSDialogOpen}
        onSubmit={async (score, feedback) => {
          try {
            const res = await apiFetch("/api/creator/indiekit/feedback", {
              method: "POST",
              headers: { "Content-Type": "application/json", },
              body: JSON.stringify({ score, feedback, projectId: selectedProjectId }),
            });
            if (!res.ok) throw new Error("Failed to submit feedback");
            toast.success("Thank you for your feedback!");
          } catch {
            toast.error("Failed to submit feedback. Please try again.");
          }
        }}
      />


      {/* Lock-step confirmation */}
      <AlertDialog
        open={confirmStepId !== null}
        onOpenChange={(open) => { if (!open) setConfirmStepId(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <Lock className="h-5 w-5 text-amber-500" />
              {confirmStepId ? WORKFLOW_CONFIRM_COPY[confirmStepId]?.title : ""}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmStepId ? WORKFLOW_CONFIRM_COPY[confirmStepId]?.body : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const step = confirmStepId;
                setConfirmStepId(null);
                if (step) executeWorkflowAction(step);
              }}
            >
              {confirmStepId ? WORKFLOW_CONFIRM_COPY[confirmStepId]?.cta : "Confirm"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
    </HelpTipsProvider>
  );
}
