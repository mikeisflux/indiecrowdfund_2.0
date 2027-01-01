import { describe, it, expect } from "vitest";
import {
  buildWhopReturnUrl,
  isAllowedWhopConfirmPath,
  readWhopOutcome,
  readWhopReturn,
  safeInternalPath,
  withWhopOutcome,
  WHOP_RETURN_PATH,
} from "@/lib/payments/whop/return-url";

describe("Whop return address", () => {
  it("allows only our own confirm endpoints", () => {
    expect(isAllowedWhopConfirmPath("/api/whop/confirm/cmydajoy0001km56vqu49zf93")).toBe(true);
    expect(isAllowedWhopConfirmPath("/api/pledges/abc123/confirm-add-items")).toBe(true);
    expect(isAllowedWhopConfirmPath("/api/pledges/abc123/confirm-modify")).toBe(true);
    expect(isAllowedWhopConfirmPath("/api/pledges/abc123/whop-card")).toBe(true);
    expect(isAllowedWhopConfirmPath("/api/pay/balance/confirm?token=abc.DEF-123_x")).toBe(true);

    expect(isAllowedWhopConfirmPath("/api/admin/payment-routing")).toBe(false);
    expect(isAllowedWhopConfirmPath("/api/pledges/abc123")).toBe(false);
    expect(isAllowedWhopConfirmPath("/api/pledges/abc123/refund")).toBe(false);
    expect(isAllowedWhopConfirmPath("/api/whop/confirm/abc/../../admin/x")).toBe(false);
    expect(isAllowedWhopConfirmPath("https://evil.example/api/whop/confirm/abc")).toBe(false);
    expect(isAllowedWhopConfirmPath("/api/pay/balance/confirm?token=a&x=1")).toBe(false);
    expect(isAllowedWhopConfirmPath(null)).toBe(false);
  });

  it("never forwards to another site", () => {
    expect(safeInternalPath("/dashboard/pledges/abc?cardSaved=1")).toBe("/dashboard/pledges/abc?cardSaved=1");
    expect(safeInternalPath("//evil.example")).toBe("/dashboard");
    expect(safeInternalPath("https://evil.example")).toBe("/dashboard");
    expect(safeInternalPath("/\\evil.example")).toBe("/dashboard");
    expect(safeInternalPath("/%2f%2fevil.example")).toBe("/dashboard");
    expect(safeInternalPath("javascript:alert(1)")).toBe("/dashboard");
    expect(safeInternalPath(null, "/")).toBe("/");
  });

  it("round-trips the confirm endpoint and the landing page", () => {
    const url = new URL(
      buildWhopReturnUrl({
        origin: "https://indiecrowdfund.com",
        confirmPath: "/api/pay/balance/confirm?token=abc",
        next: "/projects/divinity/closure-1/pledge?pledgeId=p1",
      })
    );
    expect(url.pathname).toBe(WHOP_RETURN_PATH);
    expect(url.searchParams.get("c")).toBe("/api/pay/balance/confirm?token=abc");
    expect(url.searchParams.get("next")).toBe("/projects/divinity/closure-1/pledge?pledgeId=p1");
    // It carries no status or id of its own: Whop adds those.
    expect(url.searchParams.has("status")).toBe(false);
    expect(url.searchParams.has("payment")).toBe(false);
    expect(url.searchParams.has("setup")).toBe(false);
  });

  it("reads what Whop appends", () => {
    expect(readWhopReturn(new URLSearchParams("payment=pay_abc123&status=succeeded"))).toEqual({
      status: "succeeded",
      paymentId: "pay_abc123",
      setupIntentId: null,
    });
    expect(readWhopReturn(new URLSearchParams("setup=sint_abc123&status=succeeded")).setupIntentId).toBe("sint_abc123");
    expect(readWhopReturn(new URLSearchParams("setup_intent_id=sint_x9&status=succeeded")).setupIntentId).toBe("sint_x9");
    expect(readWhopReturn(new URLSearchParams("status=failed")).status).toBe("failed");
    expect(readWhopReturn(new URLSearchParams("status=canceled")).status).toBe("canceled");
    expect(readWhopReturn(new URLSearchParams("")).status).toBeNull();
    // Ids that are not Whop's shape are dropped, not passed to the server.
    expect(readWhopReturn(new URLSearchParams("payment=<script>&setup=../x")).paymentId).toBeNull();
    expect(readWhopReturn(new URLSearchParams("payment=<script>&setup=../x")).setupIntentId).toBeNull();
  });

  it("adds the outcome to the landing page and reads it back", () => {
    const landed = withWhopOutcome("/dashboard/pledges/abc?cardSaved=1", "failed");
    expect(landed).toBe("/dashboard/pledges/abc?cardSaved=1&whop=failed");
    expect(readWhopOutcome(new URLSearchParams(landed.split("?")[1]))).toBe("failed");
    expect(withWhopOutcome("/pay/balance/tok", "success")).toBe("/pay/balance/tok?whop=success");
    expect(readWhopOutcome(new URLSearchParams("whop=anything"))).toBeNull();
  });
});
