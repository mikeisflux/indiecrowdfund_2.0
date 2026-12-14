"use client";

import { useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KeyRound, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/fetch-utils";

/**
 * "Have a code?" — redeem a creator's access code to unlock digital files
 * without a pledge on this site (Kickstarter backers, convention sales).
 */
export function RedeemCodeCard({ onRedeemed, compact = false }: { onRedeemed: () => void; compact?: boolean }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const redeem = async () => {
    const trimmed = code.trim();
    if (!trimmed) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await apiFetch("/api/backer/digital-library/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({ kind: "error", text: data.error || "That code didn't work." });
        return;
      }
      setMessage({ kind: "ok", text: data.message });
      toast.success(data.message);
      setCode("");
      onRedeemed();
    } catch {
      setMessage({ kind: "error", text: "Could not reach the server. Try again." });
    } finally {
      setBusy(false);
    }
  };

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
                Backed on Kickstarter? Enter the code from the creator to add your files.
              </p>
            </div>
          </div>
          <form
            className="flex flex-1 gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              redeem();
            }}
          >
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="Enter your code"
              className="font-mono tracking-wider uppercase"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              maxLength={40}
              aria-label="Access code"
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
