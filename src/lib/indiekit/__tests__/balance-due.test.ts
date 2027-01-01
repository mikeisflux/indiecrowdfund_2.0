import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }));
vi.mock("@/lib/email/email-templates-pledge", () => ({ sendBalanceDueEmail: vi.fn() }));

import { currentBalanceDue } from "../balance-request";

describe("currentBalanceDue", () => {
  it("is zero when the order was paid in full", () => {
    expect(currentBalanceDue({ amount: 45, rewardAmount: 25, addonsAmount: 12, shippingAmount: 8, metadata: null })).toBe(0);
  });

  it("is the gap when shipping was added after payment", () => {
    expect(currentBalanceDue({ amount: 35, rewardAmount: 35, addonsAmount: 0, shippingAmount: 8, metadata: {} })).toBe(8);
  });

  it("prefers the balance the creator set", () => {
    expect(currentBalanceDue({ amount: 45, rewardAmount: 25, addonsAmount: 12, shippingAmount: 8, metadata: { balanceDue: 14.5 } })).toBe(14.5);
  });

  // A $20 add-on was removed and refunded, but addonsAmount still said 32.
  it("does not bill for an add-on that is no longer on the order", () => {
    const stale = { amount: 45, rewardAmount: 25, addonsAmount: 32, shippingAmount: 8, metadata: {} };
    expect(currentBalanceDue(stale)).toBe(20); // the columns alone are wrong
    expect(currentBalanceDue({ ...stale, reward: { amount: 25 }, addons: [{ amount: 12 }, { amount: 0 }] })).toBe(0);
  });

  it("does not bill for a reward the backer downgraded from", () => {
    const stale = { amount: 50, rewardAmount: 499, addonsAmount: 0, shippingAmount: 0, metadata: {} };
    expect(currentBalanceDue({ ...stale, reward: { amount: 50 }, addons: [] })).toBe(0);
  });

  it("still reports a real balance when the line items are loaded", () => {
    expect(
      currentBalanceDue({ amount: 35, rewardAmount: 35, addonsAmount: 0, shippingAmount: 8, metadata: {}, reward: { amount: 35 }, addons: [] })
    ).toBe(8);
  });

  it("never invents a balance from line items the columns do not count", () => {
    // Add-on rows worth more than addonsAmount (a comped item): the lower figure wins.
    expect(
      currentBalanceDue({ amount: 45, rewardAmount: 25, addonsAmount: 12, shippingAmount: 8, metadata: {}, reward: { amount: 25 }, addons: [{ amount: 12 }, { amount: 30 }] })
    ).toBe(0);
  });
});
