"use client";

import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { ShieldAlert, CheckCircle2, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";
import {
  DESCRIPTOR_ACK_STATEMENT,
  DESCRIPTOR_TYPED_VALUE,
  STATEMENT_DESCRIPTOR,
  descriptorTypedMatches,
} from "@/lib/payments/descriptor-ack";

// Hard acknowledgement before any payment surface renders: the backer
// types the statement descriptor themselves, and the server records it
// with their IP and browser. Nothing that can run a charge is shown until
// onAcknowledged fires.
//
// The button is never silently dead. It used to be disabled until the
// typed text matched, and on phones the keyboard's autocorrect turned
// "DivinityPay" into something else without the backer noticing: they
// tapped "I acknowledge", nothing happened, and they gave up (a run of
// FAILED mobile pledges with no acknowledgement on record, one of them
// reported as "the confirmation button does nothing"). Now a tap with the
// wrong text says exactly what was typed and what is expected.
export function DescriptorAcknowledgement({
  pledgeId,
  surface,
  onAcknowledged,
}: {
  pledgeId: string | null;
  surface: string;
  onAcknowledged: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [mismatch, setMismatch] = useState<string | null>(null);

  // A new pledge id means a new acknowledgement.
  useEffect(() => {
    setDone(false);
    setTyped("");
    setMismatch(null);
  }, [pledgeId]);

  const matches = descriptorTypedMatches(typed);

  const confirm = async () => {
    if (!pledgeId || saving) return;
    if (!matches) {
      setMismatch(typed.trim());
      return;
    }
    setMismatch(null);
    setSaving(true);
    try {
      const res = await apiFetch(`/api/pledges/${pledgeId}/acknowledge-descriptor`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ typed: typed.trim(), surface }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not record your acknowledgement");
      setDone(true);
      onAcknowledged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not record your acknowledgement");
    } finally {
      setSaving(false);
    }
  };

  if (done) {
    return (
      <div className="rounded-lg border border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30 dark:border-emerald-800 p-3 flex items-center gap-2 text-sm text-emerald-800 dark:text-emerald-300">
        <CheckCircle2 className="h-4 w-4 shrink-0" />
        Statement descriptor confirmed. Your IP address has been logged for this charge.
      </div>
    );
  }

  return (
    <div
      className="rounded-lg border-2 border-red-600 bg-red-50 dark:bg-red-950/40 p-4 space-y-3"
      role="group"
      aria-labelledby="descriptor-ack-title"
    >
      <div className="flex items-start gap-2">
        <ShieldAlert className="h-5 w-5 shrink-0 text-red-700 dark:text-red-400 mt-0.5" aria-hidden="true" />
        <div>
          <p id="descriptor-ack-title" className="font-bold text-red-700 dark:text-red-400 uppercase tracking-wide text-xs">
            Required before payment
          </p>
          <p className="text-red-800 dark:text-red-200 font-semibold leading-snug mt-1">
            {DESCRIPTOR_ACK_STATEMENT}
          </p>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="descriptor-ack-input" className="text-red-800 dark:text-red-200 font-medium">
          Type <span className="font-mono font-bold">{DESCRIPTOR_TYPED_VALUE}</span> to confirm
        </Label>
        <div className="flex gap-2">
          <Input
            id="descriptor-ack-input"
            name="statement-descriptor"
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
              if (mismatch) setMismatch(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                confirm();
              }
            }}
            placeholder={DESCRIPTOR_TYPED_VALUE}
            // Phone keyboards must not "fix" the word: no autocorrect, no
            // capitalisation, no predictive text. inputMode/enterKeyHint
            // keep the plain keyboard with a Done key that submits.
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            inputMode="text"
            enterKeyHint="done"
            className={`font-mono bg-white dark:bg-background border-red-400 focus-visible:ring-red-500 ${matches ? "border-emerald-500" : ""}`}
            aria-invalid={typed.length > 0 && !matches}
            aria-describedby="descriptor-ack-hint"
            disabled={!pledgeId || saving}
          />
          <Button
            type="button"
            onClick={confirm}
            disabled={!pledgeId || typed.trim().length === 0 || saving}
            className="bg-red-700 hover:bg-red-800 text-white shrink-0"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : "I acknowledge"}
          </Button>
        </div>
        {mismatch !== null && (
          <p
            role="alert"
            className="rounded-md border border-red-400 bg-white dark:bg-red-950/60 px-3 py-2 text-sm text-red-800 dark:text-red-200"
          >
            You typed <span className="font-mono font-bold">&ldquo;{mismatch || " "}&rdquo;</span>. Please type{" "}
            <span className="font-mono font-bold">{DESCRIPTOR_TYPED_VALUE}</span> (capitals and spaces don&apos;t
            matter). If your keyboard keeps changing it, turn off autocorrect or paste it in.
          </p>
        )}
        <p id="descriptor-ack-hint" className="text-xs text-red-700 dark:text-red-300">
          Your card statement will show <span className="font-mono font-bold">{STATEMENT_DESCRIPTOR}</span>.
          {!pledgeId ? " Setting up your pledge…" : typed.length > 0 && !matches ? " That doesn't match yet." : ""}
        </p>
      </div>
    </div>
  );
}
