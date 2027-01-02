"use client";

import { Suspense, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/fetch-utils";
import {
  isAllowedWhopConfirmPath,
  readWhopReturn,
  safeInternalPath,
  withWhopOutcome,
  type WhopOutcome,
} from "@/lib/payments/whop/return-url";

/**
 * Where Whop brings a backer back to after a checkout (see
 * src/lib/payments/whop/return-url.ts). It asks our server to confirm the
 * checkout, then forwards to the page the backer started from with
 * `?whop=success|pending|failed|canceled`.
 *
 * Nothing on the address bar is trusted: the confirm endpoints read the
 * payment (or the saved card) from Whop themselves, and only the endpoints
 * on the allow-list can be called from here.
 */
function WhopReturn() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const started = useRef(false);

  useEffect(() => {
    if (started.current || !searchParams) return;
    started.current = true;

    const next = safeInternalPath(searchParams.get("next"));
    const confirmPath = searchParams.get("c");
    const result = readWhopReturn(searchParams);
    const go = (outcome: WhopOutcome) => router.replace(withWhopOutcome(next, outcome));

    if (result.status === "failed") return go("failed");
    if (result.status === "canceled") return go("canceled");
    // Nothing we are allowed to call: the Whop webhook still records it.
    if (!isAllowedWhopConfirmPath(confirmPath)) return go("pending");

    (async () => {
      // Whop can take a moment to report a payment it has just taken, and
      // our confirm answers 409 until it does. Give it a few tries.
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          const res = await apiFetch(confirmPath, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(result.setupIntentId ? { setupIntentId: result.setupIntentId } : {}),
          });
          if (res.ok) return go("success");
          // Anything but "not reported yet" will not change by asking again.
          if (res.status !== 409 && res.status !== 202 && res.status < 500) break;
        } catch {
          // Network blip: try again.
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
      // Not confirmed from here. The webhook finishes it if it was paid.
      go("pending");
    })();
  }, [router, searchParams]);

  return <Waiting />;
}

function Waiting() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3 p-6 text-center">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      <p className="text-sm text-muted-foreground">Confirming with your bank. Please keep this page open.</p>
    </div>
  );
}

export default function WhopReturnPage() {
  return (
    <Suspense fallback={<Waiting />}>
      <WhopReturn />
    </Suspense>
  );
}
