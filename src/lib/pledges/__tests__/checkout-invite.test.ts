import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import {
  buildCheckoutInvite,
  canResendInvite,
  inviteBlockedReason,
  isInviteActive,
  readCheckoutInvite,
  CHECKOUT_INVITE_DAYS,
} from "../checkout-invite";

const now = new Date("2026-12-28T12:00:00Z");

describe("checkout invite lifecycle", () => {
  it("builds an invite that expires after the configured window and counts resends", () => {
    const first = buildCheckoutInvite("creator1", null, now);
    expect(first.count).toBe(1);
    expect(new Date(first.expiresAt).getTime() - now.getTime()).toBe(CHECKOUT_INVITE_DAYS * 86400000);
    const second = buildCheckoutInvite("creator1", first, new Date("2026-12-30T12:00:00Z"));
    expect(second.count).toBe(2);
  });

  it("reads an invite back off pledge metadata and ignores junk", () => {
    const invite = buildCheckoutInvite("creator1", null, now);
    expect(readCheckoutInvite({ origin: { ip: "1.2.3.4" }, checkoutInvite: invite })).toEqual(invite);
    expect(readCheckoutInvite(null)).toBeNull();
    expect(readCheckoutInvite({})).toBeNull();
    expect(readCheckoutInvite({ checkoutInvite: { sentAt: 5 } })).toBeNull();
  });

  it("is active until it expires", () => {
    const invite = buildCheckoutInvite("creator1", null, now);
    expect(isInviteActive(invite, new Date("2027-01-10T12:00:00Z"))).toBe(true);
    expect(isInviteActive(invite, new Date("2027-01-11T12:00:01Z"))).toBe(false);
    expect(isInviteActive(null, now)).toBe(false);
  });

  it("allows one email a day per person", () => {
    const invite = buildCheckoutInvite("creator1", null, now);
    expect(canResendInvite(null, now)).toBe(true);
    expect(canResendInvite(invite, new Date("2026-12-28T20:00:00Z"))).toBe(false);
    expect(canResendInvite(invite, new Date("2026-12-29T12:00:00Z"))).toBe(true);
  });
});

describe("inviteBlockedReason", () => {
  const base = { status: "FUNDED", campaignType: "ALL_OR_NOTHING", paymentProcessor: "DIVINITYCOIN", goalAmount: 1000 };

  it("allows a funded campaign, closed or not", () => {
    expect(inviteBlockedReason(base, 1200)).toBeNull();
    expect(inviteBlockedReason({ ...base, campaignType: "KEEP_IT_ALL" }, 700)).toBeNull();
  });

  it("allows a live keep-it-all or a live all-or-nothing already at goal", () => {
    expect(inviteBlockedReason({ ...base, status: "LIVE", campaignType: "KEEP_IT_ALL" }, 10)).toBeNull();
    expect(inviteBlockedReason({ ...base, status: "LIVE" }, 1000)).toBeNull();
  });

  it("refuses campaigns that cannot settle a charge", () => {
    expect(inviteBlockedReason({ ...base, status: "FAILED" }, 100)).toMatch(/did not fund/);
    expect(inviteBlockedReason({ ...base, status: "CANCELLED" }, 5000)).toMatch(/did not fund/);
    expect(inviteBlockedReason({ ...base, status: "LIVE" }, 400)).toMatch(/not reached its goal/);
  });

  it("never opens a new PayPal payment", () => {
    expect(inviteBlockedReason({ ...base, paymentProcessor: "PAYPAL" }, 5000)).toMatch(/PayPal/);
    expect(inviteBlockedReason({ ...base, paymentProcessor: "PAYPAL_CONNECT" }, 5000)).toMatch(/PayPal/);
  });
});
