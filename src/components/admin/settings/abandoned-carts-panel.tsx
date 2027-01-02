"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AlertTriangle, CheckCircle, Loader2, ShoppingCart } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";

interface Counts {
  total: number;
  amount: number;
  byProcessor: Record<string, number>;
  oldest: string | null;
}

interface Attention {
  pledgeId: string;
  processor: string;
  amount: number;
  reason: string;
}

interface Summary {
  dryRun: boolean;
  finished: boolean;
  deleted: number;
  retired: number;
  keptPaid: number;
  keptUnverified: number;
  needsAttention: Attention[];
}

const PROCESSOR_NAMES: Record<string, string> = {
  DIVINITYCOIN: "Divinity Payments",
  WHOP: "Whop",
};

/**
 * Clear abandoned carts for every backer.
 *
 * `autoRunSignal` is bumped by the payment routing card right after the
 * processor is switched, so the carts left on the old processor are
 * cleared without anyone having to remember to do it.
 */
export function AbandonedCartsPanel({ autoRunSignal = 0 }: { autoRunSignal?: number }) {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [busy, setBusy] = useState<"preview" | "clear" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [summary, setSummary] = useState<Summary | null>(null);

  const loadCounts = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/abandoned-carts");
      if (res.ok) setCounts(await res.json());
    } catch {
      // The count is informational; the buttons still work.
    }
  }, []);

  useEffect(() => {
    loadCounts();
  }, [loadCounts]);

  const sweep = useCallback(
    async (dryRun: boolean) => {
      setBusy(dryRun ? "preview" : "clear");
      setConfirming(false);
      const totals: Summary = {
        dryRun,
        finished: false,
        deleted: 0,
        retired: 0,
        keptPaid: 0,
        keptUnverified: 0,
        needsAttention: [],
      };
      let skipIds: string[] = [];
      try {
        // Each call checks a bounded number of carts with the processor.
        for (let pass = 0; pass < 40; pass++) {
          const res = await apiFetch("/api/admin/abandoned-carts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ dryRun, skipIds }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            toast.error(data.error || "Could not clear abandoned carts");
            break;
          }
          if (typeof data.whopUnmatched === "number" && data.whopUnmatched > 0) {
            toast.warning(
              `${data.whopUnmatched} Whop payment${data.whopUnmatched === 1 ? " does" : "s do"} not match an order. The list is in your notifications and email.`,
              { duration: 15000 }
            );
          }
          totals.deleted += data.deleted || 0;
          totals.retired += data.retired || 0;
          totals.keptPaid += data.keptPaid || 0;
          totals.keptUnverified += data.keptUnverified || 0;
          totals.needsAttention = totals.needsAttention.concat(data.needsAttention || []);
          skipIds = skipIds.concat(data.examinedIds || []);
          totals.finished = !data.remaining;
          setSummary({ ...totals });
          if (!data.remaining || !(data.examinedIds || []).length) break;
        }
        if (!dryRun && totals.finished) {
          toast.success(`Cleared ${totals.deleted + totals.retired} abandoned cart${totals.deleted + totals.retired === 1 ? "" : "s"}`);
        }
      } catch {
        toast.error("Could not reach the server");
      } finally {
        setBusy(null);
        loadCounts();
      }
    },
    [loadCounts]
  );

  useEffect(() => {
    if (autoRunSignal > 0) sweep(false);
  }, [autoRunSignal, sweep]);

  const cleared = summary ? summary.deleted + summary.retired : 0;

  return (
    <div className="rounded-lg border p-4 space-y-3">
      <div className="flex items-start gap-2">
        <ShoppingCart className="h-5 w-5 mt-0.5 flex-shrink-0" />
        <div className="space-y-1">
          <p className="font-medium">Abandoned carts</p>
          <p className="text-sm text-muted-foreground">
            Checkouts a backer started and never finished. Clearing them removes the leftovers from the old
            processor so they cannot get in the way when a backer comes back. This runs by itself whenever you
            switch processors above, and once a day for carts older than two days.
          </p>
        </div>
      </div>

      {counts && (
        <p className="text-sm">
          {counts.total === 0 ? (
            "There are no abandoned carts right now."
          ) : (
            <>
              <span className="font-semibold">{counts.total}</span> abandoned cart{counts.total === 1 ? "" : "s"} worth{" "}
              <span className="font-semibold">${counts.amount.toFixed(2)}</span>
              {Object.entries(counts.byProcessor).length > 0 && (
                <>
                  {" "}
                  (
                  {Object.entries(counts.byProcessor)
                    .map(([processor, n]) => `${n} on ${PROCESSOR_NAMES[processor] ?? processor}`)
                    .join(", ")}
                  )
                </>
              )}
              {counts.oldest && <>. The oldest is from {new Date(counts.oldest).toLocaleDateString()}.</>}
            </>
          )}
        </p>
      )}

      <ul className="text-sm text-muted-foreground list-disc pl-5 space-y-1">
        <li>
          Before a cart is cleared, the processor is asked whether it was paid or had a card saved. If it was, the
          cart is left alone and listed here for you.
        </li>
        <li>Carts from the last hour are not touched, in case the backer is still typing their card number.</li>
        <li>Real pledges, saved cards waiting for a campaign to fund, and completed orders are never affected.</li>
      </ul>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => sweep(true)}>
          {busy === "preview" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
          Preview
        </Button>
        {confirming ? (
          <>
            <Button size="sm" disabled={busy !== null} onClick={() => sweep(false)}>
              Yes, clear abandoned carts
            </Button>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button size="sm" disabled={busy !== null} onClick={() => setConfirming(true)}>
            {busy === "clear" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
            Clear abandoned carts
          </Button>
        )}
        {busy && <span className="text-xs text-muted-foreground">Checking each cart with its processor. Keep this page open.</span>}
      </div>

      {summary && (
        <Alert className={summary.keptPaid > 0 ? "border-amber-500/60" : "border-green-500/50"}>
          {summary.keptPaid > 0 ? (
            <AlertTriangle className="h-4 w-4 text-amber-600" />
          ) : (
            <CheckCircle className="h-4 w-4 text-green-600" />
          )}
          <AlertTitle>
            {summary.dryRun
              ? `Preview: ${cleared} cart${cleared === 1 ? "" : "s"} would be cleared. Nothing has been changed.`
              : `${cleared} cart${cleared === 1 ? "" : "s"} cleared${summary.finished ? "" : " so far"}.`}
          </AlertTitle>
          <AlertDescription className="space-y-2">
            <p>
              {summary.deleted} never opened a checkout. {summary.retired} opened one and the processor confirmed
              nothing was paid.
              {summary.keptUnverified > 0 &&
                ` ${summary.keptUnverified} could not be checked with the processor and ${summary.dryRun ? "would be" : "were"} left alone. Try again later.`}
            </p>
            {summary.keptPaid > 0 && (
              <div>
                <p className="font-medium">
                  {summary.keptPaid} look paid and {summary.dryRun ? "would be" : "were"} left alone. These need a
                  look:
                </p>
                <ul className="list-disc pl-5">
                  {summary.needsAttention.slice(0, 25).map((a) => (
                    <li key={a.pledgeId}>
                      <span className="font-mono text-xs">{a.pledgeId}</span> · ${a.amount.toFixed(2)} ·{" "}
                      {PROCESSOR_NAMES[a.processor] ?? a.processor}: {a.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
