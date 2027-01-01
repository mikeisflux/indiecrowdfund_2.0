"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AlertTriangle, CheckCircle, Loader2, PlugZap } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";
import { AbandonedCartsPanel } from "./abandoned-carts-panel";

interface RoutingState {
  on: boolean;
  since: string | null;
  whopEnabled: boolean;
  whopEnvironment: string;
  whopSavesCards: boolean;
  counts: { live: number; funded: number; notLaunched: number; allOrNothingNotLaunched: number };
}

/**
 * The switch that sends every new payment on a Divinity Payments campaign
 * through Whop. Turning it on tests the Whop connection first and refuses
 * if Whop cannot open a checkout.
 */
export function PaymentRoutingCard() {
  const [state, setState] = useState<RoutingState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"test" | "enable" | "disable" | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  // Bumped after a switch: clears the carts left on the old processor.
  const [cartSweep, setCartSweep] = useState(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/payment-routing");
      if (res.ok) setState(await res.json());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (action: "test" | "enable" | "disable") => {
    setBusy(action);
    try {
      const res = await apiFetch("/api/admin/payment-routing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = await res.json().catch(() => ({}));
      if (action === "test") {
        if (res.ok && data.ok) {
          setTestResult({
            ok: true,
            message: data.webhookSecretSet
              ? "Whop opened a test checkout. Nobody was charged."
              : "Whop opened a test checkout, but no webhook secret is saved below. Add it so Whop can confirm payments when a backer closes the page early.",
          });
        } else {
          setTestResult({ ok: false, message: data.error || "Whop did not accept the test checkout." });
        }
        return;
      }
      if (!res.ok) {
        toast.error(data.error || "Could not change payment routing");
        setTestResult({ ok: false, message: data.error || "Could not change payment routing" });
        return;
      }
      toast.success(
        action === "enable"
          ? "New payments now go through Whop"
          : "Campaigns are using their own processor again"
      );
      setConfirming(false);
      setTestResult(null);
      setCartSweep((n) => n + 1);
      await load();
    } catch {
      toast.error("Could not reach the server");
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <Card>
        <CardContent className="py-6 flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading payment routing…
        </CardContent>
      </Card>
    );
  }
  if (!state) return null;

  const c = state.counts;

  return (
    <Card className={state.on ? "border-green-500/50" : "border-amber-500/60"}>
      <CardHeader>
        <div className="flex items-center justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <PlugZap className="h-5 w-5" />
              Send new payments through Whop
            </CardTitle>
            <CardDescription>
              Takes every new payment on a Divinity Payments campaign through Whop instead: checkout, add-ons,
              upgrades, balances and survey charges.
            </CardDescription>
          </div>
          <Badge variant={state.on ? "default" : "secondary"}>{state.on ? "On" : "Off"}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3 text-sm">
          <div className="rounded-lg border p-3">
            <div className="text-2xl font-semibold">{c.live}</div>
            <div className="text-muted-foreground">live campaigns affected</div>
          </div>
          <div className="rounded-lg border p-3">
            <div className="text-2xl font-semibold">{c.funded}</div>
            <div className="text-muted-foreground">funded campaigns (pre-orders, add-ons, balances)</div>
          </div>
          <div className="rounded-lg border p-3">
            <div className="text-2xl font-semibold">{c.notLaunched}</div>
            <div className="text-muted-foreground">not launched yet</div>
          </div>
        </div>

        <ul className="text-sm text-muted-foreground list-disc pl-5 space-y-1">
          <li>Money already collected through Divinity Payments is not moved. Those pledges keep their own refunds, disputes and payouts.</li>
          <li>Campaigns keep their setting. Turning this off sends them back to Divinity Payments at once.</li>
          <li>Switching either way clears the abandoned carts left on the processor you are leaving (see below).</li>
          {!state.whopSavesCards && (
            <li>
              An All-or-Nothing campaign that has not reached its goal still saves cards through Divinity Payments,
              because Whop charges immediately. {c.allOrNothingNotLaunched} unlaunched campaign
              {c.allOrNothingNotLaunched === 1 ? " is" : "s are"} All-or-Nothing.
            </li>
          )}
        </ul>

        {state.whopEnvironment === "sandbox" && (
          <Alert className="border-amber-500/50">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            <AlertTitle>Whop is in sandbox mode</AlertTitle>
            <AlertDescription>Switch Whop to production in the Whop settings below before turning this on.</AlertDescription>
          </Alert>
        )}

        {testResult && (
          <Alert className={testResult.ok ? "border-green-500/50" : "border-red-500/50"}>
            {testResult.ok ? <CheckCircle className="h-4 w-4 text-green-600" /> : <AlertTriangle className="h-4 w-4 text-red-600" />}
            <AlertTitle>{testResult.ok ? "Whop connection works" : "Whop connection failed"}</AlertTitle>
            <AlertDescription>{testResult.message}</AlertDescription>
          </Alert>
        )}

        {state.on ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm">
              On since {state.since ? new Date(state.since).toLocaleString() : "now"}.
            </p>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => run("test")}>
              {busy === "test" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Test Whop connection
            </Button>
            {confirming ? (
              <>
                <Button variant="destructive" size="sm" disabled={busy !== null} onClick={() => run("disable")}>
                  {busy === "disable" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                  Yes, send payments back to Divinity Payments
                </Button>
                <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => setConfirming(true)}>
                Turn off
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => run("test")}>
              {busy === "test" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
              Test Whop connection
            </Button>
            {confirming ? (
              <>
                <Button size="sm" disabled={busy !== null} onClick={() => run("enable")}>
                  {busy === "enable" && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                  Yes, switch new payments to Whop
                </Button>
                <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button size="sm" disabled={busy !== null} onClick={() => setConfirming(true)}>
                Switch new payments to Whop
              </Button>
            )}
            <p className="text-xs text-muted-foreground">Whop is tested first. If the test fails, nothing changes.</p>
          </div>
        )}

        <AbandonedCartsPanel autoRunSignal={cartSweep} />
      </CardContent>
    </Card>
  );
}
