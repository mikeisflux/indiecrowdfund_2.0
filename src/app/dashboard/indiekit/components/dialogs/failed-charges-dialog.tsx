"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Copy, Mail } from "lucide-react";
import { toast } from "sonner";
import type { FailedCharge } from "../../types";

/**
 * Who is behind the "Errored" count: checkouts that never completed. These
 * people are not backers and were not charged, so they appear nowhere else
 * in IndieKit. Listed here so the creator can reach out and invite them to
 * try again.
 */
export function FailedChargesDialog({
  open,
  onOpenChange,
  failedCharges,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  failedCharges: FailedCharge[];
}) {
  // One person can fail more than once; contact each address once.
  const toContact = Array.from(
    new Set(failedCharges.filter((f) => !f.backedSince && f.email).map((f) => f.email))
  );

  const copyEmails = async () => {
    try {
      await navigator.clipboard.writeText(toContact.join(", "));
      toast.success(`Copied ${toContact.length} email${toContact.length === 1 ? "" : "s"}`);
    } catch {
      toast.error("Could not copy. Select the addresses and copy them by hand.");
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Failed checkouts ({failedCharges.length})</DialogTitle>
          <DialogDescription>
            These people started a pledge but the payment never went through. They were not charged and are not
            counted as backers. If late pledges or pre-orders are open, you can invite them to try again.
          </DialogDescription>
        </DialogHeader>

        {failedCharges.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">No failed checkouts on this campaign.</p>
        ) : (
          <div className="space-y-3">
            {toContact.length > 0 && (
              <div className="flex items-center justify-between gap-3 rounded-md border bg-muted/40 p-3">
                <p className="text-sm">
                  {toContact.length} {toContact.length === 1 ? "person" : "people"} to follow up with
                </p>
                <Button size="sm" variant="outline" onClick={copyEmails}>
                  <Copy className="h-3.5 w-3.5 mr-1.5" />
                  Copy emails
                </Button>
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
                  {f.backedSince && (
                    <Badge className="bg-emerald-100 text-emerald-700 ml-auto">Backed successfully since</Badge>
                  )}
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
