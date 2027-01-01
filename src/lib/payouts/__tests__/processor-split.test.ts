import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/encryption", () => ({ encrypt: (s: string) => s, decrypt: (s: string) => s }));
vi.mock("@/lib/payments/whop", () => ({ getWhopClient: vi.fn() }));

import { splitProjectRails, whopShareCents } from "../processor-split";

const extras = (...cents: number[]) => ({
  whopPayments: cents.map((amountCents, i) => ({ id: `pay_${i}`, amountCents, kind: "upcharge", at: "2027-01-01T00:00:00.000Z" })),
});

describe("whopShareCents", () => {
  it("counts a Whop pledge in full", () => {
    expect(whopShareCents({ amount: 40, paymentProcessor: "WHOP", metadata: null })).toBe(4000);
  });

  it("counts nothing for a pledge paid wholly on another processor", () => {
    expect(whopShareCents({ amount: 40, paymentProcessor: "DIVINITYCOIN", metadata: {} })).toBe(0);
  });

  it("counts only the add-on payments taken on Whop", () => {
    expect(whopShareCents({ amount: 65, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000, 500) })).toBe(2500);
  });

  it("drops what an order decrease already refunded from Whop", () => {
    expect(whopShareCents({ amount: 45, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000) }, 2000)).toBe(0);
  });

  it("never exceeds the pledge amount", () => {
    expect(whopShareCents({ amount: 10, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000) })).toBe(1000);
  });
});

describe("splitProjectRails", () => {
  it("splits a mixed campaign so the two rails add up to the total", () => {
    const rails = splitProjectRails(
      [
        { id: "a", amount: 50, paymentProcessor: "DIVINITYCOIN", metadata: {} },
        { id: "b", amount: 65, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000) },
        { id: "c", amount: 30, paymentProcessor: "WHOP", metadata: null },
      ],
      new Map(),
      []
    );
    expect(rails.other.raised).toBe(95);
    expect(rails.whop.raised).toBe(50);
    expect(rails.other.raised + rails.whop.raised).toBe(145);
    expect(rails.other.backers).toBe(2);
    expect(rails.whop.backers).toBe(1);
    // One Whop checkout plus one add-on payment on a Divinity pledge.
    expect(rails.whop.transactions).toBe(2);
    expect(rails.other.transactions).toBe(2);
  });

  it("leaves a campaign with no Whop money entirely on its own rail", () => {
    const rails = splitProjectRails(
      [
        { id: "a", amount: 50, paymentProcessor: "DIVINITYCOIN", metadata: { balanceDue: 0 } },
        { id: "b", amount: 25.5, paymentProcessor: "DIVINITYCOIN", metadata: null },
      ],
      new Map(),
      [{ amount: 5, whopAmount: 0 }]
    );
    expect(rails.whop).toEqual({ raised: 0, backers: 0, transactions: 0, partialRefunds: 0 });
    expect(rails.other.raised).toBe(75.5);
    expect(rails.other.partialRefunds).toBe(5);
  });

  it("charges each partial refund to the rail the money came from", () => {
    const rails = splitProjectRails(
      [{ id: "b", amount: 65, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000) }],
      new Map(),
      [
        { amount: 30, whopAmount: 20 },
        { amount: 4, whopAmount: 0 },
      ]
    );
    expect(rails.whop.partialRefunds).toBe(20);
    expect(rails.other.partialRefunds).toBe(14);
  });

  it("takes an order decrease out of the Whop share, not the other rail", () => {
    const rails = splitProjectRails(
      [{ id: "b", amount: 45, paymentProcessor: "DIVINITYCOIN", metadata: extras(2000) }],
      new Map([["b", 2000]]),
      []
    );
    expect(rails.whop.raised).toBe(0);
    expect(rails.other.raised).toBe(45);
  });
});
