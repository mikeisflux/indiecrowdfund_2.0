"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Copy, Loader2, Mail, Send } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";
import type { FailedCharge } from "../../types";

/**
 * Who is behind the "Failed checkouts" count: checkouts that never
 * completed. These people are not backers and were not charged, so they
 * appear nowhere else in IndieKit. From here the creator can invite them to
 * finish; an invite keeps the campaign's checkout open for that one person
 * for 14 days, even after the campaign has closed.
 */
export function FailedChargesDialog({
  open,
  onOpenChange,
  failedCharges,
  projectId,
  inviteBlockedReason,
  onInvited,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  failedCharges: FailedCharge[];
  projectId?: string;
  /** Why this campaign cannot take invited checkouts; null/undefined when it can. */
  inviteBlockedReason?: string | null;
  onInvited?: () => void;
}) {
  const [sendingId, setSendingId] = useState<string | null>(null);

  // One person can fail more than once; contact each address once.
  const toContact = Array.from(
    new Set(failedCharges.filter((f) => !f.backedSince && f.email).map((f) => f.email))
  );
  const canInvite = !!projectId && !inviteBlockedReason;

  const copyEmails = async () => {
    try {
      await navigator.clipboard.writeText(toContact.join(", "));
      toast.success(`Copied ${toContact.length} email${toContact.length === 1 ? "" : "s"}`);
    } catch {
      toast.error("Could not copy. Select the addresses and copy them by hand.");
    }
  };

  const sendInvites = async (pledgeIds: string[] | "all") => {
    if (!projectId) return;
    if (
      pledgeIds === "all" &&
      !confirm(
        `Email ${toContact.length} ${toContact.length === 1 ? "person" : "people"} an invite to finish their pledge? Each invite keeps checkout open for them for 14 days, even though the campaign is closed.`
      )
    ) {
      return;
    }
    setSendingId(pledgeIds === "all" ? "all" : pledgeIds[0]);
    try {
      const res = await apiFetch("/api/creator/indiekit/checkout-invites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pledgeIds === "all" ? { projectId, all: true } : { projectId, pledgeIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not send the invite");
      if (data.sent > 0) {
        toast.success(`Invite sent to ${data.sent} ${data.sent === 1 ? "person" : "people"}`);
      } else {
        toast.info(data.skipped?.[0]?.reason || "Nobody needed an invite");
      }
      onInvited?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not send the invite");
    } finally {
      setSendingId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Failed checkouts ({failedCharges.length})</DialogTitle>
          <DialogDescription>
            These people started a pledge but the payment never went through. They were not charged and are not
            counted as backers. Send an invite and they can finish checking out for the next 14 days, even if the
            campaign has closed.
          </DialogDescription>
        </DialogHeader>

        {failedCharges.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">No failed checkouts on this campaign.</p>
        ) : (
          <div className="space-y-3">
            {inviteBlockedReason && (
              <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
                Invites are not available for this campaign. {inviteBlockedReason}
              </div>
            )}
            {toContact.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/40 p-3">
                <p className="text-sm">
                  {toContact.length} {toContact.length === 1 ? "person" : "people"} to follow up with
                </p>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={copyEmails}>
                    <Copy className="h-3.5 w-3.5 mr-1.5" />
                    Copy emails
                  </Button>
                  {canInvite && (
                    <Button size="sm" className="bg-teal-600 hover:bg-teal-700" onClick={() => sendInvites("all")} disabled={sendingId !== null}>
                      {sendingId === "all" ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Send className="h-3.5 w-3.5 mr-1.5" />}
                      Invite all
                    </Button>
                  )}
                </div>
              </div>
            )}
            {failedCharges.map((f) => (
              <div key={f.id} className="rounded-md border p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{f.name}</span>
                  {f.email && (
                    <a href={`mailto:${f.email}`} className="text-teal-600 hover:underline inline-flex items-center gap-1">
                      <Mail className="h-3 w-3" />
                      {f.email}
                    </a>
                  )}
                  <span className="ml-auto flex items-center gap-2">
                    {f.backedSince ? (
                      <Badge className="bg-emerald-100 text-emerald-700">Backed successfully since</Badge>
                    ) : (
                      <>
                        {f.invitedAt && (
                          <Badge variant="outline" className={f.inviteActive ? "border-teal-300 text-teal-700" : "text-muted-foreground"}>
                            {f.inviteActive
                              ? `Invited ${new Date(f.invitedAt).toLocaleDateString()}`
                              : `Invite expired ${f.inviteExpiresAt ? new Date(f.inviteExpiresAt).toLocaleDateString() : ""}`}
                          </Badge>
                        )}
                        {canInvite && f.email && (
                          <Button size="sm" variant="outline" onClick={() => sendInvites([f.id])} disabled={sendingId !== null}>
                            {sendingId === f.id ? <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> : <Send className="h-3.5 w-3.5 mr-1.5" />}
                            {f.invitedAt ? "Resend invite" : "Send invite"}
                          </Button>
                        )}
                      </>
                    )}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {f.reward} · ${f.amount.toFixed(2)} · {new Date(f.attemptedAt).toLocaleDateString()}
                </p>
                <p className="text-xs text-red-600 mt-1">{f.reason}</p>
              </div>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
