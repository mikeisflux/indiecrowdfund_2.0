"use client";

import { useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KeyRound, Loader2, ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";

/**
 * "Have a code?" — redeem a creator's access code to unlock digital files
 * without a pledge on this site (Kickstarter backers, convention sales).
 *
 * IndieCrowdfund backers never need this: their files arrive through the
 * campaign's distribution rules exactly as before. So in `compact` mode
 * (a library that already has books) it collapses to one line until clicked.
 */
export function RedeemCodeCard({ onRedeemed, compact = false }: { onRedeemed: () => void; compact?: boolean }) {
  const [code, setCode] = useState("");
  const [backerNumber, setBackerNumber] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [expanded, setExpanded] = useState(!compact);

  const redeem = async () => {
    const trimmed = code.trim();
    if (!trimmed) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiFetch("/api/backer/digital-library/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: trimmed, backerNumber: backerNumber.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({ kind: "error", text: data.error || "That code didn't work." });
        return;
      }
      setMessage({ kind: "ok", text: data.message });
      toast.success(data.message);
      setCode("");
      // Keep the backer number: the same backer usually has more than one code.
      onRedeemed();
    } catch {
      setMessage({ kind: "error", text: "Could not reach the server. Try again." });
    } finally {
      setBusy(false);
    }
  };

  if (!expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
        data-testid="redeem-code-toggle"
      >
        <KeyRound className="h-4 w-4 text-amber-400" />
        Backed on Kickstarter? Redeem a code
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
    );
  }

  return (
    <Card className="glass-card border-amber-500/30" data-testid="redeem-code-card">
      <CardContent className={compact ? "py-4" : "py-5"}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3 sm:w-72 shrink-0">
            <div className="p-2 rounded-lg bg-amber-500/15">
              <KeyRound className="h-5 w-5 text-amber-400" />
            </div>
            <div>
              <p className="font-semibold leading-tight">Have a code?</p>
              <p className="text-xs text-muted-foreground">
                Backed on Kickstarter? Enter the code from the creator, plus your Kickstarter backer # if they asked for it.
              </p>
            </div>
          </div>
          <form
            className="flex flex-1 flex-col gap-2 sm:flex-row"
            onSubmit={(e) => {
              e.preventDefault();
              redeem();
            }}
          >
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="Enter your code"
              className="font-mono tracking-wider uppercase sm:flex-[3]"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              maxLength={40}
              aria-label="Access code"
            />
            <Input
              value={backerNumber}
              onChange={(e) => setBackerNumber(e.target.value.replace(/[^0-9]/g, ""))}
              placeholder="Backer # (if asked)"
              className="font-mono sm:flex-[1.3] sm:min-w-[9.5rem]"
              inputMode="numeric"
              maxLength={20}
              aria-label="Kickstarter backer number"
            />
            <Button type="submit" disabled={busy || !code.trim()} className="bg-amber-500 hover:bg-amber-600 text-black shrink-0">
              {busy ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : null}
              Redeem
            </Button>
          </form>
        </div>
        {message && (
          <p className={`mt-3 text-sm ${message.kind === "ok" ? "text-emerald-500" : "text-red-500"}`} role="status">
            {message.text}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
