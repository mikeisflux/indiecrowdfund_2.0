/**
 * Where the Whop checkout form sends the browser when it is finished, and
 * how our own pages read the result.
 *
 * The Whop form (Whop Elements) runs inside our page. When a checkout
 * finishes, or when a bank sends the backer through an off-site step
 * (3-D Secure), Whop navigates the tab to the return address we gave it
 * and adds `status` plus the payment or setup id. That lands on
 * /checkout/whop/return, which asks our server to confirm (the server
 * reads the truth from Whop, never from the address bar) and then forwards
 * to the page the backer started from with `whop=<outcome>`.
 *
 * This module is imported by client components. Keep it free of server
 * imports.
 */

export const WHOP_RETURN_PATH = "/checkout/whop/return";

export type WhopOutcome = "success" | "pending" | "failed" | "canceled";

// The only endpoints the return page may call. A link someone crafts can
// therefore do nothing except ask us to re-check a checkout with Whop,
// which each of these already does safely on its own.
const CONFIRM_PATHS: RegExp[] = [
  /^\/api\/whop\/confirm\/[A-Za-z0-9_-]{1,64}$/,
  /^\/api\/pledges\/[A-Za-z0-9_-]{1,64}\/confirm-add-items$/,
  /^\/api\/pledges\/[A-Za-z0-9_-]{1,64}\/confirm-modify$/,
  /^\/api\/pledges\/[A-Za-z0-9_-]{1,64}\/whop-card$/,
  /^\/api\/pay\/balance\/confirm\?token=[A-Za-z0-9._~%-]{1,512}$/,
];

export function isAllowedWhopConfirmPath(path: string | null | undefined): path is string {
  return typeof path === "string" && CONFIRM_PATHS.some((re) => re.test(path));
}

/** A same-site path, or the fallback. Never an address on another site. */
export function safeInternalPath(value: string | null | undefined, fallback = "/dashboard"): string {
  if (!value) return fallback;
  const lower = value.toLowerCase();
  const ok =
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !lower.startsWith("/\\") &&
    !lower.includes("%2f%2f") &&
    !lower.includes("%5c") &&
    !lower.includes("javascript:") &&
    !lower.includes("data:") &&
    !/[\u0000-\u001f]/.test(value);
  return ok ? value : fallback;
}

/**
 * The address handed to Whop. `next` is the page to land on afterwards.
 * Neither may carry a `status`, `payment` or `setup` parameter of its own:
 * Whop adds those.
 */
export function buildWhopReturnUrl(input: { origin: string; confirmPath: string; next: string }): string {
  const params = new URLSearchParams({ c: input.confirmPath, next: input.next });
  return `${input.origin}${WHOP_RETURN_PATH}?${params.toString()}`;
}

export interface WhopReturn {
  status: "succeeded" | "failed" | "canceled" | "processing" | null;
  paymentId: string | null;
  setupIntentId: string | null;
}

type ParamReader = { get(name: string): string | null };

/** Read what Whop appended to the return address. */
export function readWhopReturn(params: ParamReader): WhopReturn {
  const raw = (params.get("status") || "").toLowerCase();
  const status =
    raw === "succeeded" || raw === "success"
      ? "succeeded"
      : raw === "failed" || raw === "error"
        ? "failed"
        : raw === "canceled" || raw === "cancelled"
          ? "canceled"
          : raw === "processing"
            ? "processing"
            : null;
  const payment = params.get("payment") || params.get("payment_id");
  const setup = params.get("setup") || params.get("setup_intent_id") || params.get("setup_intent");
  return {
    status,
    paymentId: payment && /^pay_[A-Za-z0-9]+$/.test(payment) ? payment : null,
    setupIntentId: setup && /^sint_[A-Za-z0-9]+$/.test(setup) ? setup : null,
  };
}

/** `next` with the outcome added, for the page the backer started from. */
export function withWhopOutcome(next: string, outcome: WhopOutcome): string {
  const [pathAndQuery, hash = ""] = next.split("#");
  const [path, query = ""] = pathAndQuery.split("?");
  const params = new URLSearchParams(query);
  params.set("whop", outcome);
  return `${path}?${params.toString()}${hash ? `#${hash}` : ""}`;
}

/** The outcome a page was returned to with, if any. */
export function readWhopOutcome(params: ParamReader): WhopOutcome | null {
  const v = params.get("whop");
  return v === "success" || v === "pending" || v === "failed" || v === "canceled" ? v : null;
}
