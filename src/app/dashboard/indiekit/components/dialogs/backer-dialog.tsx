"use client";

import { listItemUnits, unitLabel } from "@/lib/surveys/item-units";
import { useState, useEffect, useCallback } from "react";
import { fetchWithRetry, apiFetch } from "@/lib/fetch-utils";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import {
  Eye,
  Edit,
  Mail,
  AlertCircle,
  Circle,
  Check,
  Download,
  FileText,
  Package,
  Truck,
  History,
  MoreHorizontal,
  RefreshCw,
  Link2,
  HelpCircle,
  Users,
  Plus,
  ExternalLink,
  DollarSign,
  MessageSquare,
  Printer,
  Undo2,
  ClipboardList,
  Loader2,
  Layers,
  Send,
  Copy,
  Trash2, ClipboardPen,
} from "lucide-react";
import { toast } from "sonner";
import type { Backer } from "../../types";
import { STATUS_COLORS, STATUS_LABELS } from "../../types";
import { AddressValidationDialog } from "./address-validation-dialog";
import { BalanceEditorDialog } from "./balance-editor-dialog";
import { EditOrderDialog } from "./edit-order-dialog";
import { TrackingDialog } from "./tracking-dialog";
import { TrackingForm, type TrackingInfo } from "./tracking-editor";
import { RefundDialog } from "./refund-dialog";
import { NotesDialog } from "./notes-dialog";
import { NotesPanel } from "./notes-panel";
import { EmailComposerDialog } from "./email-composer-dialog";
import { CancelOrderDialog } from "./confirm-dialog";
import { PackingSlipDialog } from "./packing-slip-dialog";
import { UpgradeAssigner, type UpgradeQuestion } from "../tabs/production-tab";

interface BackerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  backer: Backer | null;
  availableAddons?: { id: string; name: string; price: number }[];
  /** Campaign slug, for the public campaign-page link. */
  projectSlug?: string;
  /** Campaign title, for email template placeholders. */
  projectTitle?: string;
  onRefresh?: () => void;
}

interface SurveyData {
  survey: {
    id: string;
    introTitle?: string;
    introMessage?: string;
    collectAddresses: boolean;
    status: string;
    addressesLocked: boolean;
  } | null;
  /** Set when the backer confirmed their order through Order Lock. */
  orderLock?: { status: "LOCKED"; lockedAt?: string | null; charged: boolean } | null;
  questions: {
    itemQuestions: {
      id: string;
      itemName: string;
      itemDescription?: string;
      variants: { id: string; variantType: string; options: string[] }[];
      customQuestions: { id: string; question: string; questionType: string; options: string[] }[];
    }[];
    backerQuestions: {
      id: string;
      question: string;
      questionType: string;
      options: string[];
    }[];
  };
  response: {
    itemResponses?: Record<string, { variants?: Record<string, string>; customAnswers?: Record<string, string | string[]> }>;
    backerResponses?: Record<string, string | string[]>;
    shippingAddress?: Record<string, string>;
    isComplete: boolean;
    completedAt?: string;
    completedBy?: string | null;
  } | null;
}

export function BackerDialog({ open, onOpenChange, backer, availableAddons = [], projectSlug, projectTitle, onRefresh }: BackerDialogProps) {
  const [activeTab, setActiveTab] = useState("order");

  // Real data for the Segments / Emails tabs (previously hardcoded
  // "Early Bird Backers" chips and a static placeholder). Loaded lazily
  // when the tab is first opened.
  interface BackerSegmentRow {
    id: string;
    name: string;
    isDynamic: boolean;
    containsPledge?: boolean;
    backerCount: number;
    criteria?: string;
  }
  const [segmentsData, setSegmentsData] = useState<BackerSegmentRow[] | null>(null);
  const [segmentBusy, setSegmentBusy] = useState<string | null>(null);
  interface EmailHistoryRow {
    id: string;
    type: string;
    subject: string | null;
    sentAt: string;
    openedAt: string | null;
  }
  const [emailHistory, setEmailHistory] = useState<EmailHistoryRow[] | null>(null);
  const [showAddressValidation, setShowAddressValidation] = useState(false);
  const [showBalanceEditor, setShowBalanceEditor] = useState(false);
  const [showEditOrder, setShowEditOrder] = useState(false);
  const [showTracking, setShowTracking] = useState(false);
  // Inline tracking editor on the Shipping tab.
  const [editingTracking, setEditingTracking] = useState(false);
  const [trackingSaving, setTrackingSaving] = useState(false);
  const [confirmRemoveTracking, setConfirmRemoveTracking] = useState(false);

  // One save path for the Shipping tab's inline form and the Add/Edit dialog.
  const saveTracking = async (tracking: TrackingInfo) => {
    if (!backer?.projectId) return;
    setTrackingSaving(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_tracking",
          pledgeId: backer.id,
          projectId: backer.projectId,
          carrier: tracking.carrier,
          trackingNumber: tracking.trackingNumber,
          notifyBacker: tracking.notifyBacker,
          markAsShipped: tracking.markAsShipped,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast.error(data.error || "Failed to save tracking info");
        return;
      }
      toast.success(backer.tracking ? "Tracking number updated" : "Tracking number saved");
      if (tracking.notifyBacker) {
        toast.info(`Shipping notification sent to ${backer.email}`);
      }
      setEditingTracking(false);
      onRefresh?.();
    } catch {
      toast.error("Failed to save tracking info");
    } finally {
      setTrackingSaving(false);
    }
  };

  const removeTracking = async (revertShipped: boolean) => {
    if (!backer?.projectId) return;
    setTrackingSaving(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "remove_tracking",
          pledgeId: backer.id,
          projectId: backer.projectId,
          revertShipped,
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        toast.error(data.error || "Failed to remove tracking");
        return;
      }
      toast.success(revertShipped ? "Tracking removed and order marked not shipped" : "Tracking number removed");
      setConfirmRemoveTracking(false);
      onRefresh?.();
    } catch {
      toast.error("Failed to remove tracking");
    } finally {
      setTrackingSaving(false);
    }
  };

  const copyTrackingNumber = () => {
    if (!backer?.tracking) return;
    navigator.clipboard
      .writeText(backer.tracking.number)
      .then(() => toast.success("Tracking number copied"))
      .catch(() => toast.error("Could not copy"));
  };
  const [showRefund, setShowRefund] = useState(false);
  const [refundSuggestedAmount, setRefundSuggestedAmount] = useState<number | undefined>(undefined);
  const [refundSuggestedReason, setRefundSuggestedReason] = useState<string | undefined>(undefined);
  const [showNotes, setShowNotes] = useState(false);
  // Bumped whenever the full NotesDialog closes so the inline NotesPanel
  // re-fetches and reflects any add/delete done in the dialog. The panel
  // and dialog both write to the same /api/creator/indiekit/notes
  // endpoint -- this keeps them in sync without prop-drilling state.
  const [notesRefreshKey, setNotesRefreshKey] = useState(0);
  const [showEmailComposer, setShowEmailComposer] = useState(false);
  const [showCancelOrder, setShowCancelOrder] = useState(false);
  const [showPackingSlip, setShowPackingSlip] = useState(false);
  const [resendingCharge, setResendingCharge] = useState(false);

  // Survey data state
  const [surveyData, setSurveyData] = useState<SurveyData | null>(null);
  const [surveyLoading, setSurveyLoading] = useState(false);
  const [surveyError, setSurveyError] = useState<string | null>(null);
  const [reopeningSurvey, setReopeningSurvey] = useState(false);

  // Upgrade add-on assignments: fetched per pledge from the production API
  // (eligible items, per-copy picks, suggestion parsed from any old
  // free-text answer) and saved one modifier at a time.
  const [upgradeQuestions, setUpgradeQuestions] = useState<UpgradeQuestion[] | null>(null);
  const [upgradeBusy, setUpgradeBusy] = useState<string | null>(null);


  // Fetch survey data when switching to survey tab
  const fetchSurveyData = useCallback(async () => {
    if (!backer) return;

    setSurveyLoading(true);
    setSurveyError(null);

    try {
      const res = await fetchWithRetry(`/api/creator/indiekit/surveys/${backer.id}`);
      if (!res.ok) {
        throw new Error("Failed to load survey data");
      }
      const data = await res.json();
      setSurveyData(data);
    } catch (error) {
      console.error("Error fetching survey data:", error);
      setSurveyError("Failed to load survey responses");
    } finally {
      setSurveyLoading(false);
    }
  }, [backer]);

  // Fetch survey data when tab changes to survey
  useEffect(() => {
    if (activeTab === "survey" && backer && !surveyData) {
      fetchSurveyData();
    }
  }, [activeTab, backer, surveyData, fetchSurveyData]);

  // Reset survey data when dialog closes or backer changes
  useEffect(() => {
    if (!open) {
      setSurveyData(null);
      setSurveyError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!backer || activeTab !== "segments" || segmentsData !== null) return;
    fetch(`/api/creator/indiekit/segments?projectId=${backer.projectId}&pledgeId=${backer.id}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setSegmentsData(data?.segments ?? []))
      .catch(() => setSegmentsData([]));
  }, [activeTab, backer, segmentsData]);

  useEffect(() => {
    if (!backer || activeTab !== "emails" || emailHistory !== null) return;
    fetch(`/api/creator/indiekit/backers/emails?projectId=${backer.projectId}&pledgeId=${backer.id}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setEmailHistory(data?.emails ?? []))
      .catch(() => setEmailHistory([]));
  }, [activeTab, backer, emailHistory]);

  // Get modifier addons from the backer's addons
  const modifierAddons = backer?.addons?.filter(addon => addon.isModifier) || [];
  const hasModifierAddons = modifierAddons.length > 0;

  const backerProjectId = backer?.projectId;
  const backerId = backer?.id;
  const loadUpgradeQuestions = useCallback(async () => {
    if (!backerProjectId || !backerId || !hasModifierAddons) return;
    try {
      const res = await fetchWithRetry(`/api/creator/indiekit/production?projectId=${backerProjectId}&pledgeId=${backerId}`);
      if (!res.ok) throw new Error("Could not load upgrade assignments");
      const out = await res.json();
      setUpgradeQuestions(out.questions || []);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not load upgrade assignments");
    }
  }, [backerProjectId, backerId, hasModifierAddons]);

  useEffect(() => {
    if (open) loadUpgradeQuestions();
  }, [open, loadUpgradeQuestions]);

  if (!backer) return null;

  const toggleSegmentMembership = async (segment: { id: string; name: string; containsPledge?: boolean }) => {
    if (!backer) return;
    setSegmentBusy(segment.id);
    try {
      const res = await apiFetch("/api/creator/indiekit/segments", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: backer.projectId,
          segmentId: segment.id,
          action: segment.containsPledge ? "remove_member" : "add_member",
          pledgeId: backer.id,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to update segment");
      toast.success(
        segment.containsPledge
          ? `Removed from "${segment.name}"`
          : `Added to "${segment.name}"`
      );
      setSegmentsData(null); // refetch on next render
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to update segment");
    } finally {
      setSegmentBusy(null);
    }
  };

  const handleViewAsBacker = () => {
    // Open creator view of the backer's survey in new tab
    window.open(`/dashboard/indiekit/survey/${backer.id}`, '_blank');
  };

  const handleCancelOrder = async () => {
    try {
      const res = await apiFetch("/api/creator/indiekit/backers", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          action: "cancel_order",
          pledgeIds: [backer.id],
          projectId: backer.projectId,
        }),
      });
      if (!res.ok) throw new Error("Failed to cancel order");
      toast.success("Order cancelled");
      onOpenChange(false);
    } catch (error) {
      toast.error("Failed to cancel order");
      console.error("Cancel order error:", error);
    }
  };

  const handleResendSurvey = async () => {
    try {
      const res = await apiFetch("/api/creator/indiekit/backers", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          action: "send_survey_reminder",
          pledgeIds: [backer.id],
          projectId: backer.projectId,
        }),
      });
      if (!res.ok) throw new Error("Failed to resend survey");
      toast.success(`Survey resent to ${backer.email}`);
    } catch (error) {
      toast.error("Failed to resend survey");
      console.error("Resend survey error:", error);
    }
  };

  // Reopen this one backer's submitted survey so they can fix their own
  // answers (e.g. a 4-pack that was only asked about once). Leaves every
  // other backer alone, unlike "Request Updated Survey".
  const handleReopenSurvey = async () => {
    const note = window.prompt(
      `Reopen ${backer.name || backer.email}'s survey so they can change their answers? They'll get an email with a link.\n\nOptional note to include (what to fix):`,
      ""
    );
    if (note === null) return;
    setReopeningSurvey(true);
    try {
      const res = await apiFetch(`/api/creator/indiekit/surveys/${backer.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reopen", note: note.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to reopen survey");
      toast.success(data.emailed ? `Survey reopened and ${backer.email} was emailed` : "Survey reopened");
      fetchSurveyData();
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to reopen survey");
    } finally {
      setReopeningSurvey(false);
    }
  };

  const handlePushToFulfillment = async () => {
    try {
      const res = await apiFetch("/api/creator/indiekit/backers", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          action: "push_to_fulfillment",
          pledgeIds: [backer.id],
          projectId: backer.projectId,
        }),
      });
      if (!res.ok) throw new Error("Failed to push to fulfillment");
      toast.success(`Order pushed to fulfillment`);
    } catch (error) {
      toast.error("Failed to push to fulfillment");
      console.error("Push to fulfillment error:", error);
    }
  };

  // Set this order's fulfilment status by hand, in either direction.
  const handleSetFulfillmentStatus = async (status: "NOT_STARTED" | "IN_PROGRESS" | "SHIPPED" | "DELIVERED") => {
    if (!backer?.projectId) {
      toast.error("Missing project information");
      return;
    }
    try {
      const res = await apiFetch("/api/creator/indiekit/backers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_fulfillment_status",
          pledgeIds: [backer.id],
          projectId: backer.projectId,
          fulfillmentStatus: status,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to change status");
      toast.success(`Status set to ${status.toLowerCase().replace("_", " ")}`);
      onRefresh?.();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to change status");
    }
  };

  const handleResendChargeRequest = async () => {
    if (!backer?.projectId) {
      toast.error("Missing project information");
      return;
    }

    const balanceDue = Number(backer.balance?.balanceDue || 0);

    if (balanceDue <= 0) {
      toast.info("No balance due for this backer");
      return;
    }

    setResendingCharge(true);
    try {
      const res = await apiFetch("/api/creator/indiekit/orders/notify-balance", {
        method: "POST",
        headers: { "Content-Type": "application/json", },
        body: JSON.stringify({
          pledgeId: backer.id,
          projectId: backer.projectId,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to send charge request");
      }

      const data = await res.json();
      if (data.deduplicated) {
        toast.info("Notification was already sent recently");
      } else {
        toast.success(`Charge request sent to ${backer.email} for $${data.balanceDue.toFixed(2)}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to send charge request");
      console.error("Resend charge request error:", error);
    } finally {
      setResendingCharge(false);
    }
  };

  const saveUpgradeAssignment = async (modifierAddonId: string, picks: (string | null)[]) => {
    if (!backer?.projectId) return;
    const key = `assign:${backer.id}:${modifierAddonId}`;
    setUpgradeBusy(key);
    try {
      const res = await apiFetch("/api/creator/indiekit/production", {
        method: "POST",
        json: { projectId: backer.projectId, action: "assign_units", pledgeId: backer.id, modifierAddonId, picks },
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || "Failed to save upgrade assignment");
      toast.success("Upgrade assigned");
      await loadUpgradeQuestions();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save upgrade assignment");
    } finally {
      setUpgradeBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader className="flex flex-row items-center justify-between">
          <div>
            <DialogTitle className="flex items-center gap-2 flex-wrap">
              {backer.backerNumber ? `Backer #${backer.backerNumber}` : "Backer"} — {backer.name}
              <span className="text-sm font-normal text-muted-foreground">({backer.email})</span>
              <Button variant="outline" size="sm" className="ml-2" onClick={handleViewAsBacker}>
                <Eye className="h-3 w-3 mr-1" />
                View as Backer
              </Button>
              <Button variant="outline" size="sm" onClick={handleResendSurvey}>
                <RefreshCw className="h-3 w-3 mr-1" />
                Resend
              </Button>
              <Button variant="outline" size="sm" onClick={() => {
                navigator.clipboard.writeText(`${window.location.origin}/dashboard/pledges/${backer.id}/survey`);
                toast.success("Survey link copied to clipboard");
              }}>
                <Link2 className="h-3 w-3" />
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => window.open('/indiekit-handbook?tab=backers', '_blank')}
                title="Open backer management help"
              >
                <HelpCircle className="h-3 w-3" />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm">
                    Actions
                    <MoreHorizontal className="h-3 w-3 ml-1" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => setShowEmailComposer(true)}>
                    <Mail className="h-4 w-4 mr-2" />
                    Send Email
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleResendSurvey}>
                    <RefreshCw className="h-4 w-4 mr-2" />
                    Resend Survey
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setShowNotes(true)}>
                    <MessageSquare className="h-4 w-4 mr-2" />
                    Add Note
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setShowEditOrder(true)}>
                    <Edit className="h-4 w-4 mr-2" />
                    Edit Order
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setShowBalanceEditor(true)}>
                    <DollarSign className="h-4 w-4 mr-2" />
                    Adjust Balance
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleResendChargeRequest}
                    disabled={resendingCharge || ((Number(backer.balance?.pledgeLevelAmount || 0) + Number(backer.balance?.addonsAmount || 0) + Number(backer.balance?.shippingAmount || 0)) - Number(backer.balance?.pledgeAmount || 0)) <= 0}
                  >
                    {resendingCharge ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />}
                    {resendingCharge ? "Sending..." : "Resend Charge Request"}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => setShowRefund(true)}
                    disabled={backer.status === "refunded" || backer.status === "chargeback"}
                  >
                    <Undo2 className="h-4 w-4 mr-2" />
                    {backer.status === "refunded" ? "Already refunded" : backer.status === "chargeback" ? "Charged back" : "Issue Refund"}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setShowTracking(true)}>
                    <Truck className="h-4 w-4 mr-2" />
                    {backer.tracking ? "Edit Tracking" : "Add Tracking"}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setShowPackingSlip(true)}>
                    <Printer className="h-4 w-4 mr-2" />
                    Packing Slip
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handlePushToFulfillment}>
                    <Package className="h-4 w-4 mr-2" />
                    Push to Fulfillment
                  </DropdownMenuItem>
                  {/* Set the fulfilment status by hand, in either direction:
                      the way to take a Complete order back to In Progress. */}
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <ClipboardList className="h-4 w-4 mr-2" />
                      Change Status
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent>
                      {([
                        ["NOT_STARTED", "Not Pushed"],
                        ["IN_PROGRESS", "In Progress (Pushed)"],
                        ["SHIPPED", "Shipped"],
                        ["DELIVERED", "Complete (Delivered)"],
                      ] as const).map(([value, label]) => (
                        <DropdownMenuItem key={value} onClick={() => handleSetFulfillmentStatus(value)}>
                          {label}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-red-600" onClick={() => setShowCancelOrder(true)}>
                    Cancel Order
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            View and manage backer details, order status, and fulfillment
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-6">
          {/* Status and Shipping Info Cards */}
          <div className="grid md:grid-cols-2 gap-4">
            {/* Status Card */}
            <div className="rounded-lg border p-4">
              <h4 className="font-medium mb-3">Status</h4>
              {!backer.surveyCompleted ? (
                <div>
                  <Badge className="bg-red-600 text-white mb-2">SURVEY NOT COMPLETED</Badge>
                  <ul className="text-sm text-muted-foreground space-y-1 mt-2">
                    {!backer.addressComplete && (
                      <li className="flex items-center gap-2">
                        <Circle className="h-2 w-2" />
                        Address information required
                      </li>
                    )}
                    <li className="flex items-center gap-2">
                      <Circle className="h-2 w-2" />
                      Survey question completion required
                    </li>
                  </ul>
                </div>
              ) : (
                <Badge className="bg-green-600 text-white">SURVEY COMPLETE</Badge>
              )}
              <div className="mt-4 flex items-center gap-2">
                <Badge className={STATUS_COLORS[backer.status]}>
                  {STATUS_LABELS[backer.status]}
                </Badge>
              </div>
            </div>

            {/* Shipping Address Card */}
            <div className="rounded-lg border p-4">
              <div className="flex justify-between items-start mb-3">
                <h4 className="font-medium">Shipping Information</h4>
                <Button variant="ghost" size="sm" onClick={() => setShowAddressValidation(true)}>
                  <Edit className="h-3 w-3 mr-1" />
                  Edit
                </Button>
              </div>
              {backer.shippingAddress ? (
                <div className="text-sm">
                  <p>{backer.shippingAddress.name}</p>
                  <p>{backer.shippingAddress.line1}</p>
                  {backer.shippingAddress.line2 && <p>{backer.shippingAddress.line2}</p>}
                  <p>
                    {backer.shippingAddress.city}, {backer.shippingAddress.state} {backer.shippingAddress.postalCode}
                  </p>
                  <p>{backer.shippingAddress.country}</p>
                </div>
              ) : (
                <div className="text-center py-4">
                  <AlertCircle className="h-6 w-6 text-amber-500 mx-auto mb-2" />
                  <p className="text-sm text-red-600 font-medium">Address Incomplete</p>
                  <p className="text-xs text-muted-foreground">
                    Address City, Line 1, Postal Code, Phone Number, and State are missing
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Notes panel -- pinned above the tabs so the creator sees
              backer notes in every section (Order, Shipping, etc.)
              instead of having to remember to open the dropdown -> Notes
              dialog. Add/delete go straight to the same
              /api/creator/indiekit/notes that the full NotesDialog
              uses; notesRefreshKey bumps when the dialog closes so the
              panel reflects changes made there. */}
          <NotesPanel
            pledgeId={backer.id}
            refreshKey={notesRefreshKey}
            onOpenFullDialog={() => setShowNotes(true)}
          />

          {/* Tabs */}
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className="w-full justify-start flex-wrap">
              <TabsTrigger value="order">Order</TabsTrigger>
              <TabsTrigger value="survey">Survey</TabsTrigger>
              <TabsTrigger value="digital">Digital Downloads</TabsTrigger>
              <TabsTrigger value="shipping">Shipping</TabsTrigger>
              <TabsTrigger value="packages">Packages</TabsTrigger>
              <TabsTrigger value="emails">Emails</TabsTrigger>
              <TabsTrigger value="segments">Segments</TabsTrigger>
              <TabsTrigger value="changelog">Changelog</TabsTrigger>
            </TabsList>

            {/* Order Tab */}
            <TabsContent value="order" className="space-y-4">
              <div className="grid md:grid-cols-2 gap-4">
                {/* Balance Card */}
                <div className="rounded-lg border p-4">
                  <div className="flex justify-between items-center mb-3">
                    <h4 className="font-medium">Balance</h4>
                    <Button variant="ghost" size="sm" onClick={() => setShowBalanceEditor(true)}>
                      <DollarSign className="h-3 w-3 mr-1" />
                      Adjust
                    </Button>
                  </div>
                  <div className="space-y-2 text-sm">
                    <div className="flex justify-between items-center">
                      <div className="flex items-center gap-2">
                        <span>Amount Pledged</span>
                        <Check className="h-3 w-3 text-green-500" />
                      </div>
                      <span>(${Number(backer.balance?.pledgeAmount || 0).toFixed(2)})</span>
                    </div>
                    <div className="text-xs">
                      <span className="text-muted-foreground">Indiecrowdfund</span>
                      <span className="text-muted-foreground"> (Collected)</span>
                    </div>
                    {projectSlug && (
                      <Button
                        variant="link"
                        size="sm"
                        className="text-teal-600 p-0 h-auto text-xs"
                        onClick={() => window.open(`/projects/${projectSlug}`, '_blank')}
                      >
                        View campaign page
                        <ExternalLink className="h-3 w-3 ml-1" />
                      </Button>
                    )}
                    <div className="border-t pt-2 mt-2">
                      <div className="flex justify-between">
                        <span>Pledge Level</span>
                        <span>${Number(backer.balance?.pledgeLevelAmount || 0).toFixed(2)}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">${Number(backer.rewardAmount || 0).toFixed(2)} - {backer.reward}</p>
                    </div>
                    <div className="flex justify-between">
                      <span>Add-ons</span>
                      <span>${Number(backer.balance?.addonsAmount || 0).toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Shipping</span>
                      <span>${Number(backer.balance?.shippingAmount || 0).toFixed(2)}</span>
                    </div>
                    <div className="border-t pt-2 mt-2 font-medium">
                      {(() => {
                        const diff = Number(backer.balance?.balanceDue || 0);
                        if (diff < -0.005) {
                          // Credit owed to customer (order total is less than what they paid)
                          const creditAmount = Math.abs(diff);
                          return (
                            <>
                              <div className="flex justify-between">
                                <span>Credit (Refund Owed)</span>
                                <span className="text-green-600">
                                  ${creditAmount.toFixed(2)}
                                </span>
                              </div>
                              <Button
                                variant="link"
                                size="sm"
                                className="text-teal-600 p-0 h-auto text-xs mt-1"
                                onClick={() => {
                                  setRefundSuggestedAmount(creditAmount);
                                  setRefundSuggestedReason("overcharge");
                                  setShowRefund(true);
                                }}
                              >
                                <Undo2 className="h-3 w-3 mr-1" />
                                Issue Refund
                              </Button>
                            </>
                          );
                        } else if (diff > 0.005) {
                          // Balance due from customer
                          return (
                            <>
                              <div className="flex justify-between">
                                <span>Balance Due</span>
                                <span className="text-red-600">
                                  ${diff.toFixed(2)}
                                </span>
                              </div>
                              <Button
                                variant="link"
                                size="sm"
                                className="text-teal-600 p-0 h-auto text-xs mt-1"
                                onClick={handleResendChargeRequest}
                                disabled={resendingCharge}
                              >
                                {resendingCharge ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Send className="h-3 w-3 mr-1" />}
                                {resendingCharge ? "Sending..." : "Send Charge Request"}
                              </Button>
                            </>
                          );
                        } else {
                          // Balanced
                          return (
                            <div className="flex justify-between">
                              <span>Balance</span>
                              <span className="text-green-600">$0.00</span>
                            </div>
                          );
                        }
                      })()}
                    </div>
                  </div>
                </div>

                {/* Items Card */}
                <div className="rounded-lg border p-4">
                  <div className="flex justify-between items-center mb-3">
                    <h4 className="font-medium">Items ({(backer.items?.length || 0) + (backer.addons?.length || 0)})</h4>
                    <Button variant="ghost" size="sm" onClick={() => setShowPackingSlip(true)}>Pack List</Button>
                  </div>
                  <div className="space-y-3">
                    <div>
                      <p className="text-xs text-muted-foreground font-medium mb-2 flex justify-between">
                        <span>Main Reward</span>
                        <span>QTY</span>
                      </p>
                      <div className="space-y-1">
                        {backer.items?.length ? backer.items.map((item, idx) => (
                          <div key={idx} className="flex justify-between text-sm">
                            <span>{item.name}</span>
                            <span>{item.quantity}</span>
                          </div>
                        )) : <p className="text-sm text-muted-foreground italic">No reward selected</p>}
                      </div>
                    </div>
                    {backer.addons && backer.addons.length > 0 && (
                      <div className="border-t pt-2">
                        <p className="text-xs text-muted-foreground font-medium mb-2 flex justify-between">
                          <span>Add-ons ({backer.addons.length})</span>
                          <span>QTY</span>
                        </p>
                        <div className="space-y-1">
                          {backer.addons.map((addon) => (
                            <div key={addon.id} className="flex justify-between text-sm">
                              <span>{addon.name}</span>
                              <span>{addon.quantity}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Manually Added Items */}
                    <div className="border-t pt-2">
                      <p className="text-xs text-muted-foreground font-medium mb-2 flex justify-between">
                        <span>Manually Added Items (0)</span>
                        <span>QTY</span>
                      </p>
                      <p className="text-sm text-muted-foreground italic">nothing added</p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="mt-3"
                        onClick={() => setShowEditOrder(true)}
                      >
                        <Plus className="h-3 w-3 mr-1" />
                        Add Items
                      </Button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Upgrade add-ons: which item each copy applies to. Shared
                  picker with the Production tab; the backer's own survey
                  writes the same rows. */}
              {hasModifierAddons && (
                <div className="rounded-lg border p-4">
                  <div className="flex items-center gap-2 mb-3">
                    <Layers className="h-5 w-5 text-purple-600" />
                    <h4 className="font-medium">Upgrades</h4>
                    {backer.needsModifierAssignment && (
                      <Badge className="bg-amber-100 text-amber-700">Needs Assignment</Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground mb-4">
                    Which item each upgrade add-on applies to. This sets the production SKU for that copy.
                  </p>
                  {upgradeQuestions === null ? (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="h-3 w-3 animate-spin" /> Loading…
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {upgradeQuestions.map((q) => (
                        <UpgradeAssigner
                          key={q.modifierAddonId}
                          question={q}
                          busy={upgradeBusy}
                          busyKey={`assign:${backer.id}:${q.modifierAddonId}`}
                          onAssign={(picks) => saveUpgradeAssignment(q.modifierAddonId, picks)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </TabsContent>

            {/* Survey Tab */}
            <TabsContent value="survey" className="space-y-4">
              <div className="rounded-lg border p-4">
                <div className="flex justify-between items-center mb-4">
                  <h4 className="font-medium flex items-center gap-2">
                    <ClipboardList className="h-5 w-5 text-teal-600" />
                    Survey Responses
                  </h4>
                  <Badge variant={backer.surveyCompleted ? "default" : "secondary"}>
                    {backer.surveyCompleted ? "Completed" : "Pending"}
                  </Badge>
                </div>

                {surveyLoading ? (
                  <div className="flex items-center justify-center py-8">
                    <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                  </div>
                ) : surveyError ? (
                  <div className="text-center py-6">
                    <AlertCircle className="h-8 w-8 text-red-500 mx-auto mb-2" />
                    <p className="text-sm text-red-600">{surveyError}</p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      onClick={fetchSurveyData}
                    >
                      <RefreshCw className="h-4 w-4 mr-2" />
                      Retry
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {/* Status message */}
                    {surveyData?.orderLock ? (
                      <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 dark:bg-emerald-950/30 dark:border-emerald-900">
                        <p className="text-sm font-medium text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
                          <Check className="h-4 w-4" />
                          Order confirmed &amp; locked by the backer
                          {surveyData.orderLock.lockedAt
                            ? ` on ${new Date(surveyData.orderLock.lockedAt).toLocaleDateString()}`
                            : ""}
                        </p>
                        <p className="text-xs text-emerald-700 dark:text-emerald-400 mt-1">
                          They confirmed the reward, add-ons and shipping address shown on this card through the Order Lock
                          request{surveyData.orderLock.charged ? " and their payment is collected" : ""}. The order is frozen for print and shipping.
                        </p>
                      </div>
                    ) : backer.surveyCompleted ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm text-muted-foreground">
                          {surveyData?.response?.completedBy === "CREATOR"
                            ? "This survey was filled in on the backer's behalf. Responses below."
                            : "This backer has completed their survey. View their responses below."}
                        </p>
                        {surveyData?.survey && (
                          <div className="flex items-center gap-1">
                            <Button variant="ghost" size="sm" onClick={() => window.open(`/dashboard/indiekit/survey/${backer.id}/fill`, "_blank")}>
                              <ClipboardPen className="h-4 w-4 mr-1" />
                              Edit answers
                            </Button>
                            <Button variant="ghost" size="sm" onClick={handleReopenSurvey} disabled={reopeningSurvey} title="Let the backer change their own answers">
                              <RefreshCw className={`h-4 w-4 mr-1 ${reopeningSurvey ? "animate-spin" : ""}`} />
                              Reopen for backer
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-amber-50 rounded-lg border border-amber-200">
                        <div className="flex items-center gap-2">
                          <AlertCircle className="h-4 w-4 text-amber-600" />
                          <p className="text-sm text-amber-800">
                            This backer has not yet completed their survey.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Button variant="outline" size="sm" onClick={handleResendSurvey}>
                            <RefreshCw className="h-4 w-4 mr-1" />
                            Remind
                          </Button>
                          {surveyData?.survey && (
                            <Button size="sm" className="bg-teal-600 hover:bg-teal-700" onClick={() => window.open(`/dashboard/indiekit/survey/${backer.id}/fill`, "_blank")}>
                              <ClipboardPen className="h-4 w-4 mr-1" />
                              Fill out for them
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Survey not configured/sent yet */}
                    {!surveyData?.survey ? (
                      <div className="bg-muted/50 rounded-lg p-4 text-center">
                        <p className="text-sm text-muted-foreground">
                          {surveyData?.orderLock
                            ? "No survey has been sent for this campaign yet. The backer's locked reward, add-ons and shipping address are on the Details tab; send the survey to collect variants and answers."
                            : "No survey has been configured or sent for this project yet."}
                        </p>
                      </div>
                    ) : (
                      <>
                        {/* Display survey questions and responses */}
                        <div className="space-y-3 pt-2 border-t">
                          {/* Item Questions & Responses */}
                          {surveyData?.questions?.itemQuestions?.flatMap((item) => {
                            // One block per unit held (add-ons bought in quantity
                            // answer once per unit, keyed "<id>#n").
                            const units = listItemUnits(surveyData?.response?.itemResponses, item.id);
                            const blocks = units.length ? units : [{ unit: 0, key: item.id, response: undefined }];
                            return blocks.map(({ unit, key, response: itemResponse }) => (
                              <div key={key} className="bg-muted/50 rounded-lg p-4">
                                <p className="text-sm font-medium mb-2">{unitLabel(item.itemName, unit, blocks.length)}</p>
                                {item.itemDescription && (
                                  <p className="text-xs text-muted-foreground mb-2">{item.itemDescription}</p>
                                )}

                                {/* Variant selections */}
                                {item.variants.map((variant) => {
                                  const selection = itemResponse?.variants?.[variant.id];
                                  return (
                                    <div key={variant.id} className="flex justify-between text-sm py-1 border-b last:border-0">
                                      <span className="text-muted-foreground">{variant.variantType}:</span>
                                      <span className="font-medium">{selection || <span className="text-amber-600 italic">Not selected</span>}</span>
                                    </div>
                                  );
                                })}

                                {/* Custom question answers */}
                                {item.customQuestions.map((q) => {
                                  const answer = itemResponse?.customAnswers?.[q.id];
                                  return (
                                    <div key={q.id} className="mt-2">
                                      <p className="text-xs text-muted-foreground">{q.question}</p>
                                      <p className="text-sm">
                                        {answer
                                          ? Array.isArray(answer)
                                            ? answer.join(", ")
                                            : answer
                                          : <span className="text-amber-600 italic">No answer</span>}
                                      </p>
                                    </div>
                                  );
                                })}
                              </div>
                            ));
                          })}

                          {/* Backer Questions & Responses */}
                          {surveyData?.questions?.backerQuestions?.map((q) => {
                            const answer = surveyData?.response?.backerResponses?.[q.id];
                            return (
                              <div key={q.id} className="bg-muted/50 rounded-lg p-4">
                                <p className="text-xs text-muted-foreground font-medium mb-1">{q.question}</p>
                                <p className="text-sm">
                                  {answer
                                    ? Array.isArray(answer)
                                      ? answer.join(", ")
                                      : answer
                                    : <span className="text-amber-600 italic">No answer</span>}
                                </p>
                              </div>
                            );
                          })}

                          {/* No questions configured message */}
                          {(!surveyData?.questions?.itemQuestions?.length &&
                            !surveyData?.questions?.backerQuestions?.length) && (
                            <div className="bg-muted/50 rounded-lg p-4">
                              <p className="text-xs text-muted-foreground font-medium mb-1">Survey questions</p>
                              <p className="text-sm">No detailed survey questions configured for this backer&apos;s reward tier.</p>
                            </div>
                          )}
                        </div>

                        <Button variant="outline" size="sm" onClick={handleViewAsBacker}>
                          <Eye className="h-4 w-4 mr-2" />
                          View Full Survey
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </TabsContent>

            {/* Digital Downloads Tab */}
            <TabsContent value="digital" className="space-y-4">
              {backer.digitalDownloads && backer.digitalDownloads.length > 0 ? (
                <div className="space-y-3">
                  {backer.digitalDownloads.map((download, idx) => (
                    <div key={idx} className="flex items-center justify-between rounded-lg border p-3">
                      <div className="flex items-center gap-3">
                        <FileText className="h-5 w-5 text-purple-600" />
                        <div>
                          <p className="font-medium text-sm">{download.name}</p>
                          {download.distributedAt && (
                            <p className="text-xs text-muted-foreground">Distributed {download.distributedAt}</p>
                          )}
                        </div>
                      </div>
                      <Badge variant={download.downloaded ? "default" : "secondary"}>
                        {download.downloaded ? "Downloaded" : "Not Downloaded"}
                      </Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border p-4 text-center">
                  <Download className="h-8 w-8 text-muted-foreground mx-auto mb-2" />
                  <p className="text-sm text-muted-foreground">No digital downloads for this backer</p>
                </div>
              )}
            </TabsContent>

            {/* Shipping Tab */}
            <TabsContent value="shipping" className="space-y-4">
              <div className="rounded-lg border p-4">
                <div className="flex items-center justify-between gap-3 mb-3">
                  <h4 className="font-medium">Shipping Status</h4>
                  <Badge className={STATUS_COLORS[backer.status]}>{STATUS_LABELS[backer.status]}</Badge>
                </div>
                <div className="flex items-center gap-3">
                  <Truck className="h-5 w-5 text-teal-600" />
                  <div>
                    <p className="font-medium">
                      {backer.status === "shipped" ? "Shipped" : STATUS_LABELS[backer.status]}
                    </p>
                    {backer.shippedAt && (
                      <p className="text-sm text-muted-foreground">
                        Marked shipped {new Date(backer.shippedAt).toLocaleDateString()}
                      </p>
                    )}
                    {backer.status === "shipped" && !backer.tracking && (
                      <p className="text-sm text-amber-600">
                        Marked shipped, but no tracking number is on file.
                      </p>
                    )}
                  </div>
                </div>

                {/* Tracking: view, edit and remove right here. */}
                <div className="mt-4 rounded-md border bg-muted/40 p-3">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <p className="text-xs font-medium text-muted-foreground">TRACKING</p>
                    {!editingTracking && !confirmRemoveTracking && (
                      <div className="flex items-center gap-1">
                        {backer.tracking && (
                          <Button variant="ghost" size="sm" onClick={copyTrackingNumber} title="Copy tracking number">
                            <Copy className="h-3.5 w-3.5 mr-1" />
                            Copy
                          </Button>
                        )}
                        <Button variant="outline" size="sm" onClick={() => setEditingTracking(true)}>
                          <Edit className="h-3 w-3 mr-1" />
                          {backer.tracking ? "Edit" : "Add tracking"}
                        </Button>
                      </div>
                    )}
                  </div>

                  {editingTracking ? (
                    <TrackingForm
                      compact
                      current={backer.tracking ?? null}
                      alreadyShipped={backer.status === "shipped"}
                      backerEmail={backer.email}
                      saving={trackingSaving}
                      onSave={saveTracking}
                      onCancel={() => setEditingTracking(false)}
                    />
                  ) : backer.tracking ? (
                    <div className="space-y-3">
                      <div>
                        <p className="font-mono text-base break-all select-all">{backer.tracking.number}</p>
                        <p className="text-sm text-muted-foreground">
                          {backer.tracking.carrier || "Carrier not identified"}
                          {backer.tracking.url && (
                            <>
                              {" · "}
                              <a
                                href={backer.tracking.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-teal-700 hover:underline inline-flex items-center gap-1"
                              >
                                Track package <ExternalLink className="h-3 w-3" />
                              </a>
                            </>
                          )}
                        </p>
                        <p className="text-xs text-muted-foreground mt-1">
                          {backer.tracking.source === "manual"
                            ? `Entered by you${backer.tracking.addedAt ? ` on ${new Date(backer.tracking.addedAt).toLocaleDateString()}` : ""}`
                            : "Pulled from your shipping provider"}
                        </p>
                      </div>

                      {confirmRemoveTracking ? (
                        <div className="rounded-md border border-red-200 bg-red-50 dark:bg-red-950/30 dark:border-red-900 p-3 space-y-2">
                          <p className="text-sm text-red-800 dark:text-red-200">
                            Remove this tracking number from the order? The backer will no longer see it.
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={trackingSaving}
                              onClick={() => removeTracking(false)}
                            >
                              {trackingSaving ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Trash2 className="h-3 w-3 mr-1" />}
                              Remove tracking
                            </Button>
                            {backer.status === "shipped" && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="border-red-300 text-red-700 hover:bg-red-100"
                                disabled={trackingSaving}
                                onClick={() => removeTracking(true)}
                              >
                                <Undo2 className="h-3 w-3 mr-1" />
                                Remove & mark not shipped
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" disabled={trackingSaving} onClick={() => setConfirmRemoveTracking(false)}>
                              Cancel
                            </Button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-2">
                          {backer.tracking.url && (
                            <Button size="sm" variant="outline" asChild>
                              <a href={backer.tracking.url} target="_blank" rel="noopener noreferrer">
                                <ExternalLink className="h-3 w-3 mr-1" />
                                Open carrier tracking
                              </a>
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-red-700 hover:text-red-800 hover:bg-red-50"
                            onClick={() => setConfirmRemoveTracking(true)}
                          >
                            <Trash2 className="h-3 w-3 mr-1" />
                            Remove
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="py-2">
                      <p className="text-sm text-muted-foreground">
                        No tracking number on this order. Add one here, or push the order to your shipping
                        provider and sync tracking from the Packages tab.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </TabsContent>

            {/* Packages Tab */}
            <TabsContent value="packages" className="space-y-4">
              <div className="rounded-lg border p-4 space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="font-medium">Fulfillment</h4>
                  <Badge variant="secondary">
                    {backer.status === "shipped"
                      ? "Shipped"
                      : backer.status === "pushed"
                        ? "Pushed to fulfillment"
                        : backer.status === "push_errored"
                          ? "Push errored"
                          : "Not pushed"}
                  </Badge>
                </div>
                <div>
                  <p className="text-xs font-medium text-muted-foreground mb-2">PACKAGE CONTENTS</p>
                  <div className="space-y-1 text-sm">
                    {(backer.items || []).map((item, i) => (
                      <div key={`i-${i}`} className="flex justify-between">
                        <span>{item.name}</span>
                        <span className="text-muted-foreground">×{item.quantity}</span>
                      </div>
                    ))}
                    {(backer.addons || []).filter(a => !a.isModifier).map((addon, i) => (
                      <div key={`a-${i}`} className="flex justify-between">
                        <span>{addon.name}</span>
                        <span className="text-muted-foreground">×{addon.quantity}</span>
                      </div>
                    ))}
                    {(backer.items || []).length === 0 && (backer.addons || []).length === 0 && (
                      <p className="text-muted-foreground">No physical items on this order</p>
                    )}
                  </div>
                </div>
                {backer.tracking && (
                  <p className="text-xs text-muted-foreground">
                    Tracking: <span className="font-mono">{backer.tracking.number}</span>
                    {backer.tracking.carrier ? ` (${backer.tracking.carrier})` : ""}
                  </p>
                )}
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setShowTracking(true)}>
                    <Package className="h-3 w-3 mr-1" />
                    {backer.tracking ? "Edit tracking" : "Add tracking"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      window.open(
                        `/api/creator/indiekit/packing-slips?projectId=${backer.projectId}&pledgeIds=${backer.id}`,
                        "_blank"
                      )
                    }
                  >
                    Packing Slip
                  </Button>
                </div>
              </div>
            </TabsContent>

            {/* Emails Tab */}
            <TabsContent value="emails" className="space-y-4">
              <div className="rounded-lg border p-4">
                <div className="flex justify-between items-center mb-4">
                  <h4 className="font-medium">Email History</h4>
                  <Button variant="outline" size="sm" onClick={() => setShowEmailComposer(true)}>
                    <Mail className="h-3 w-3 mr-1" />
                    Send Email
                  </Button>
                </div>
                {emailHistory === null ? (
                  <p className="text-sm text-muted-foreground text-center py-4">Loading…</p>
                ) : emailHistory.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-4">
                    No emails logged for this backer yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {emailHistory.map((e) => (
                      <div key={e.id} className="flex items-start justify-between gap-3 p-2 border rounded">
                        <div className="min-w-0">
                          <p className="text-sm font-medium truncate">{e.subject || e.type}</p>
                          <p className="text-xs text-muted-foreground">
                            {new Date(e.sentAt).toLocaleString()} · {e.type}
                          </p>
                        </div>
                        <Badge variant={e.openedAt ? "default" : "secondary"} className="shrink-0 text-[10px]">
                          {e.openedAt ? "Opened" : "Sent"}
                        </Badge>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </TabsContent>

            {/* Segments Tab */}
            <TabsContent value="segments" className="space-y-4">
              <div className="rounded-lg border p-4">
                <h4 className="font-medium mb-1">Backer Segments</h4>
                <p className="text-sm text-muted-foreground mb-4">
                  This backer&apos;s segment memberships. Criteria-based segments are computed
                  automatically; list segments can be toggled here.
                </p>
                {segmentsData === null ? (
                  <p className="text-sm text-muted-foreground text-center py-4">Loading…</p>
                ) : segmentsData.length === 0 ? (
                  <p className="text-sm text-muted-foreground text-center py-4">
                    No segments on this campaign yet — create them under Backers → Segments.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {segmentsData.map((segment) => (
                      <div key={segment.id} className="flex items-center justify-between p-3 bg-muted/50 rounded-lg">
                        <div className="flex items-center gap-2 min-w-0">
                          <Users className={`h-4 w-4 shrink-0 ${segment.containsPledge ? "text-teal-600" : "text-muted-foreground"}`} />
                          <span className="text-sm font-medium truncate">{segment.name}</span>
                          {segment.isDynamic && segment.criteria ? (
                            <Badge variant="secondary" className="shrink-0">Auto</Badge>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {segment.containsPledge && (
                            <Badge className="bg-teal-100 text-teal-700">Member</Badge>
                          )}
                          {!(segment.isDynamic && segment.criteria) && (
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => toggleSegmentMembership(segment)}
                              disabled={segmentBusy === segment.id}
                            >
                              {segment.containsPledge ? "Remove" : "Add"}
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </TabsContent>

            {/* Changelog Tab */}
            <TabsContent value="changelog" className="space-y-4">
              {backer.activity && backer.activity.length > 0 ? (
                <div className="space-y-3">
                  {backer.activity.map((entry, idx) => (
                    <div key={idx} className="flex items-start gap-3 text-sm">
                      <div className="h-2 w-2 rounded-full bg-teal-500 mt-1.5 flex-shrink-0" />
                      <div>
                        <p className="font-medium">{entry.action}</p>
                        {entry.details && <p className="text-muted-foreground">{entry.details}</p>}
                        <p className="text-xs text-muted-foreground">{entry.date}</p>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border p-4 text-center">
                  <History className="h-8 w-8 text-muted-foreground mx-auto mb-2" />
                  <p className="text-sm text-muted-foreground">No activity recorded yet</p>
                </div>
              )}
            </TabsContent>
          </Tabs>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button className="bg-teal-600 hover:bg-teal-700" onClick={() => setShowEmailComposer(true)}>
            <Mail className="h-4 w-4 mr-2" />
            Contact Backer
          </Button>
        </DialogFooter>
      </DialogContent>

      {/* Sub-dialogs */}
      <AddressValidationDialog
        open={showAddressValidation}
        onOpenChange={setShowAddressValidation}
        originalAddress={backer.shippingAddress ? {
          line1: backer.shippingAddress.line1,
          line2: backer.shippingAddress.line2,
          city: backer.shippingAddress.city,
          state: backer.shippingAddress.state || "",
          postalCode: backer.shippingAddress.postalCode,
          country: backer.shippingAddress.country,
        } : null}
        onConfirm={async (address) => {
          if (!backer.projectId) return;
          try {
            const res = await apiFetch("/api/creator/indiekit/address", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                projectId: backer.projectId,
                pledgeId: backer.id,
                address,
              }),
            });
            if (!res.ok) {
              const data = await res.json();
              toast.error(data.error || "Failed to save address");
            } else {
              onRefresh?.();
            }
          } catch {
            toast.error("Failed to save address");
          }
        }}
      />

      <BalanceEditorDialog
        open={showBalanceEditor}
        onOpenChange={setShowBalanceEditor}
        backerId={backer.id}
        backerName={backer.name}
        currentBalance={backer.balance?.balanceDue || 0}
        onSave={async (adjustment) => {
          if (!backer.projectId) return;
          try {
            const res = await apiFetch("/api/creator/indiekit/orders", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "adjust_balance",
                pledgeId: backer.id,
                projectId: backer.projectId,
                adjustmentType: adjustment.type,
                amount: adjustment.amount,
                reason: adjustment.reason,
              }),
            });
            if (!res.ok) {
              const data = await res.json();
              toast.error(data.error || "Failed to save balance adjustment");
            } else {
              toast.success(`Balance ${adjustment.type === "credit" ? "credit" : "charge"} of $${adjustment.amount.toFixed(2)} applied`);
              onRefresh?.();
            }
          } catch {
            toast.error("Failed to save balance adjustment");
          }
        }}
      />

      <EditOrderDialog
        open={showEditOrder}
        onOpenChange={setShowEditOrder}
        pledgeId={backer.id}
        projectId={backer.projectId || ""}
        backerName={backer.name}
        backerEmail={backer.email}
        reward={backer.reward ? { name: backer.reward, amount: backer.rewardAmount } : null}
        rewardId={backer.rewardId}
        currentAddons={backer.addons || []}
        availableAddons={availableAddons}
        shippingAmount={backer.balance?.shippingAmount || 0}
        originalPledgeAmount={backer.pledgeAmount}
        onSaved={onRefresh}
        onRefundNeeded={(amount) => {
          setRefundSuggestedAmount(amount);
          setRefundSuggestedReason("overcharge");
          setShowRefund(true);
        }}
      />

      <TrackingDialog
        open={showTracking}
        onOpenChange={setShowTracking}
        orderId={backer.id}
        backerName={backer.name}
        backerEmail={backer.email}
        current={backer.tracking ?? null}
        alreadyShipped={backer.status === "shipped"}
        onSave={saveTracking}
      />

      <RefundDialog
        open={showRefund}
        onOpenChange={(open) => {
          setShowRefund(open);
          if (!open) {
            // Clear suggested amount when dialog closes
            setRefundSuggestedAmount(undefined);
            setRefundSuggestedReason(undefined);
          }
        }}
        pledgeId={backer.id}
        projectId={backer.projectId}
        backerName={backer.name}
        backerEmail={backer.email}
        totalPaid={backer.balance?.pledgeAmount || 0}
        paymentProcessor={backer.paymentProcessor}
        suggestedAmount={refundSuggestedAmount}
        suggestedReason={refundSuggestedReason}
        onRefundComplete={() => {
          setRefundSuggestedAmount(undefined);
          setRefundSuggestedReason(undefined);
          onRefresh?.();
          onOpenChange(false); // Close backer dialog after refund
        }}
      />

      <NotesDialog
        open={showNotes}
        onOpenChange={(open) => {
          setShowNotes(open);
          // When the full dialog closes, refresh the inline panel so
          // adds/deletes made in the dialog land in the pinned view too.
          if (!open) setNotesRefreshKey((k) => k + 1);
        }}
        backerId={backer.id}
        backerName={backer.name}
        onSave={() => { /* notes-dialog handles persistence internally */ }}
      />

      <EmailComposerDialog
        open={showEmailComposer}
        onOpenChange={setShowEmailComposer}
        recipientEmail={backer.email}
        recipientName={backer.name}
        onSend={async (email) => {
          // Fill the template placeholders with this backer's REAL data
          // before sending — they used to go out literally as
          // "Hi {{backer_name}},".
          const surveyUrl = `${window.location.origin}/dashboard/pledges/${backer.id}/survey`;
          const substitute = (text: string) =>
            text
              .replace(/{{backer_name}}/g, backer.name || "there")
              .replace(/{{pledge_level}}/g, backer.reward || "your pledge")
              .replace(/{{pledge_amount}}/g, `$${Number(backer.balance?.balanceDue || backer.balance?.pledgeAmount || 0).toFixed(2)}`)
              .replace(/{{survey_link}}/g, surveyUrl)
              .replace(/{{project_name}}/g, projectTitle || "our campaign");
          try {
            const res = await apiFetch("/api/creator/email/compose", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                to: email.to,
                subject: substitute(email.subject),
                content: substitute(email.body),
                projectId: backer.projectId,
                trackOpens: email.trackOpens,
              }),
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              toast.error(err.error || "Failed to send email");
              return false;
            }
            return true;
          } catch {
            toast.error("Failed to send email");
            return false;
          }
        }}
      />

      <CancelOrderDialog
        open={showCancelOrder}
        onOpenChange={setShowCancelOrder}
        orderId={backer.id}
        backerName={backer.name}
        onConfirm={handleCancelOrder}
      />

      <PackingSlipDialog
        open={showPackingSlip}
        onOpenChange={setShowPackingSlip}
        projectId={backer.projectId}
        orderId={backer.id}
        backerName={backer.name}
        backerEmail={backer.email}
        shippingAddress={backer.shippingAddress ? {
          name: backer.shippingAddress.name || backer.name,
          line1: backer.shippingAddress.line1,
          line2: backer.shippingAddress.line2,
          city: backer.shippingAddress.city,
          state: backer.shippingAddress.state || "",
          postalCode: backer.shippingAddress.postalCode,
          country: backer.shippingAddress.country,
        } : {
          name: backer.name,
          line1: "Address not provided",
          city: "Unknown",
          state: "",
          postalCode: "",
          country: "United States",
        }}
        items={[
          ...(backer.items?.map(item => ({
            name: item.name,
            sku: item.sku || `SKU-${item.name.substring(0, 3).toUpperCase()}`,
            quantity: item.quantity,
          })) || []),
          ...(backer.addons?.map(addon => ({
            name: addon.name,
            sku: `ADDON-${addon.name.substring(0, 3).toUpperCase()}`,
            quantity: addon.quantity,
          })) || []),
        ]}
        pledgeLevel={backer.reward}
      />
    </Dialog>
  );
}
