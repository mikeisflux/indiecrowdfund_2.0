import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Clearing abandoned carts must never clear a cart that was paid.
 * These tests drive the real sweep against an in-memory pledge table,
 * with the two processors answering whatever each test needs.
 */

interface Row {
  id: string;
  paymentProcessor: string;
  amount: number;
  createdAt: Date;
  status: string;
  deletedAt: Date | null;
  confirmationEmailSent: boolean;
  chargedImmediately: boolean;
  stripePaymentMethodId: string | null;
  divinityCoinPaymentMethodId: string | null;
  whopPaymentMethodId: string | null;
  paypalAuthorizationId: string | null;
  divinityCoinPaymentId: string | null;
  divinityCoinCheckoutSessionId: string | null;
  divinityCoinSetupIntentId: string | null;
  whopCheckoutId: string | null;
  whopPaymentId: string | null;
  lastFailureReason: string | null;
}

const state = vi.hoisted(() => ({
  rows: [] as Row[],
  addonDeletes: [] as string[],
  localPayments: [] as { pledgeId: string }[],
}));

// The parts of the cart filter the sweep re-applies on every write.
function stillACart(r: Row, where: Record<string, unknown>): boolean {
  if (where.id !== undefined && typeof where.id === "string" && r.id !== where.id) return false;
  const notIn = (where.id as { notIn?: string[] } | undefined)?.notIn;
  if (notIn && notIn.includes(r.id)) return false;
  if (r.status !== "PENDING" || r.deletedAt || r.confirmationEmailSent) return false;
  if (r.stripePaymentMethodId || r.divinityCoinPaymentMethodId || r.whopPaymentMethodId || r.paypalAuthorizationId) return false;
  const cutoff = (where.createdAt as { lt: Date }).lt;
  if (!(r.createdAt < cutoff)) return false;
  const processors = (where.paymentProcessor as { in: string[] }).in;
  if (!processors.includes(r.paymentProcessor)) return false;
  for (const key of ["divinityCoinPaymentId", "divinityCoinCheckoutSessionId", "divinityCoinSetupIntentId", "whopCheckoutId", "whopPaymentId"] as const) {
    if (key in where && where[key] === null && r[key] !== null) return false;
  }
  return true;
}

vi.mock("@/lib/db", () => ({
  db: {
    pledge: {
      findMany: vi.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
        state.rows
          .filter((r) => stillACart(r, where))
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .slice(0, take ?? 1000)
          .map((r) => ({ ...r }))
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = state.rows.filter((r) => stillACart(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const hit = state.rows.filter((r) => stillACart(r, where));
        state.rows = state.rows.filter((r) => !hit.includes(r));
        return { count: hit.length };
      }),
    },
    pledgeAddon: {
      deleteMany: vi.fn(async ({ where }: { where: { pledgeId: string } }) => {
        state.addonDeletes.push(where.pledgeId);
        return { count: 0 };
      }),
    },
    emailLog: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    divinityCoinTransaction: { findMany: vi.fn(async () => state.localPayments) },
  },
}));

vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { logger: l };
});

const lookupDcPledgePayment = vi.fn();
const getDcSetupIntent = vi.fn();
vi.mock("@/lib/payments/divinitycoin/saved-cards", () => ({
  lookupDcPledgePayment: (...a: unknown[]) => lookupDcPledgePayment(...a),
  getDcSetupIntent: (...a: unknown[]) => getDcSetupIntent(...a),
}));

const whop = vi.hoisted(() => ({ payments: [] as Record<string, unknown>[], fail: false }));
vi.mock("@/lib/payments/whop/config", () => ({
  getWhopConfig: async () => ({ companyId: "biz_test" }),
  getWhopClient: async () => ({
    payments: {
      list: () => ({
        async *[Symbol.asyncIterator]() {
          if (whop.fail) throw new Error("Whop is down");
          for (const p of whop.payments) yield p;
        },
      }),
    },
  }),
}));

const findWhopSetupIntent = vi.fn();
vi.mock("@/lib/payments/whop/saved-cards", () => ({
  findWhopSetupIntent: (...a: unknown[]) => findWhopSetupIntent(...a),
}));

import { clearAbandonedCarts, decideCart, CART_CLEARED_REASON } from "@/lib/pledges/abandoned-carts";

const HOURS = 60 * 60 * 1000;
function cart(over: Partial<Row> & { id: string }): Row {
  return {
    paymentProcessor: "DIVINITYCOIN",
    amount: 25,
    createdAt: new Date(Date.now() - 5 * HOURS),
    status: "PENDING",
    deletedAt: null,
    confirmationEmailSent: false,
    chargedImmediately: true,
    stripePaymentMethodId: null,
    divinityCoinPaymentMethodId: null,
    whopPaymentMethodId: null,
    paypalAuthorizationId: null,
    divinityCoinPaymentId: null,
    divinityCoinCheckoutSessionId: null,
    divinityCoinSetupIntentId: null,
    whopCheckoutId: null,
    whopPaymentId: null,
    lastFailureReason: null,
    ...over,
  };
}
const find = (id: string) => state.rows.find((r) => r.id === id);

beforeEach(() => {
  state.rows = [];
  state.addonDeletes = [];
  state.localPayments = [];
  whop.payments = [];
  whop.fail = false;
  lookupDcPledgePayment.mockReset();
  getDcSetupIntent.mockReset();
  findWhopSetupIntent.mockReset();
  lookupDcPledgePayment.mockResolvedValue({ success: true, paid: false, paymentIntentId: null, sessionId: null });
  findWhopSetupIntent.mockResolvedValue({ status: "not_found" });
});

describe("decideCart", () => {
  it("clears only what cannot have been paid", () => {
    expect(decideCart({ kind: "none" })).toBe("delete");
    expect(decideCart({ kind: "unpaid" })).toBe("retire");
    expect(decideCart({ kind: "paid", detail: "x" })).toBe("keep");
    expect(decideCart({ kind: "unknown", detail: "x" })).toBe("keep");
  });
});

describe("clearAbandonedCarts: Divinity Payments", () => {
  it("deletes a cart that never opened a checkout, without asking the processor", async () => {
    state.rows = [cart({ id: "a" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.deleted).toBe(1);
    expect(find("a")).toBeUndefined();
    expect(lookupDcPledgePayment).not.toHaveBeenCalled();
  });

  it("marks a cart not completed once the processor confirms nothing was paid, and keeps the row", async () => {
    state.rows = [cart({ id: "a", divinityCoinCheckoutSessionId: "cs_1", divinityCoinPaymentId: "pi_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.retired).toBe(1);
    expect(r.deleted).toBe(0);
    expect(find("a")?.status).toBe("FAILED");
    expect(find("a")?.lastFailureReason).toBe(CART_CLEARED_REASON);
  });

  it("leaves a paid cart exactly as it is and reports it", async () => {
    lookupDcPledgePayment.mockResolvedValue({ success: true, paid: true, paymentIntentId: "pi_paid", sessionId: "cs_1" });
    state.rows = [cart({ id: "a", amount: 55, divinityCoinCheckoutSessionId: "cs_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.deleted + r.retired).toBe(0);
    expect(r.keptPaid).toBe(1);
    expect(r.needsAttention).toEqual([
      { pledgeId: "a", processor: "DIVINITYCOIN", amount: 55, reason: expect.stringContaining("successful payment") },
    ]);
    expect(find("a")?.status).toBe("PENDING");
  });

  it("leaves a cart alone when the processor cannot be reached", async () => {
    lookupDcPledgePayment.mockResolvedValue({ success: false, error: "timeout" });
    state.rows = [cart({ id: "a", divinityCoinPaymentId: "pi_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptUnverified).toBe(1);
    expect(r.needsAttention).toEqual([]);
    expect(find("a")?.status).toBe("PENDING");
  });

  it("leaves a cart alone when a card was saved for it", async () => {
    getDcSetupIntent.mockResolvedValue({ success: true, status: "succeeded", paymentMethodId: "pm_1" });
    state.rows = [cart({ id: "a", chargedImmediately: false, divinityCoinSetupIntentId: "seti_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptPaid).toBe(1);
    expect(find("a")?.status).toBe("PENDING");
  });

  it("leaves a cart alone when our own ledger already holds a payment for it", async () => {
    state.localPayments = [{ pledgeId: "a" }];
    state.rows = [cart({ id: "a" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptPaid).toBe(1);
    expect(find("a")).toBeDefined();
  });

  it("does not clear a cart the backer finished while the processor was being asked", async () => {
    state.rows = [cart({ id: "a", divinityCoinCheckoutSessionId: "cs_1" })];
    lookupDcPledgePayment.mockImplementation(async () => {
      // The webhook lands in the middle of the sweep.
      const row = find("a")!;
      row.confirmationEmailSent = true;
      row.status = "COMPLETED";
      return { success: true, paid: false, paymentIntentId: null, sessionId: null };
    });
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.retired).toBe(0);
    expect(find("a")?.status).toBe("COMPLETED");
    expect(find("a")?.lastFailureReason).toBeNull();
  });
});

describe("clearAbandonedCarts: Whop", () => {
  it("clears a Whop cart that Whop holds no payment for", async () => {
    state.rows = [cart({ id: "w", paymentProcessor: "WHOP", whopCheckoutId: "ch_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.retired).toBe(1);
    expect(find("w")?.status).toBe("FAILED");
  });

  it("keeps a Whop cart whose checkout was paid, found by checkout or by pledge id", async () => {
    whop.payments = [
      { id: "pay_1", status: "paid", checkout_configuration_id: "ch_1", metadata: {} },
      { id: "pay_2", status: "pending", metadata: { pledgeId: "w2" } },
      // An unpaid attempt and an add-on payment prove nothing about a cart.
      { id: "pay_3", status: "open", checkout_configuration_id: "ch_3", metadata: {} },
      { id: "pay_4", status: "paid", metadata: { pledgeId: "w3", type: "upcharge" } },
    ];
    state.rows = [
      cart({ id: "w1", paymentProcessor: "WHOP", whopCheckoutId: "ch_1" }),
      cart({ id: "w2", paymentProcessor: "WHOP", whopCheckoutId: "ch_2" }),
      cart({ id: "w3", paymentProcessor: "WHOP", whopCheckoutId: "ch_3" }),
    ];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptPaid).toBe(2);
    expect(r.retired).toBe(1);
    expect(find("w1")?.status).toBe("PENDING");
    expect(find("w2")?.status).toBe("PENDING");
    expect(find("w3")?.status).toBe("FAILED");
  });

  it("clears no Whop cart when Whop cannot be read", async () => {
    whop.fail = true;
    state.rows = [cart({ id: "w", paymentProcessor: "WHOP", whopCheckoutId: "ch_1" })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptUnverified).toBe(1);
    expect(find("w")?.status).toBe("PENDING");
  });

  it("keeps a save-card cart when Whop shows the card was saved", async () => {
    findWhopSetupIntent.mockResolvedValue({ status: "succeeded", card: { paymentMethodId: "pm", memberId: "m", setupIntentId: "s" } });
    state.rows = [cart({ id: "w", paymentProcessor: "WHOP", whopCheckoutId: "ch_1", chargedImmediately: false })];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.keptPaid).toBe(1);
    expect(find("w")?.status).toBe("PENDING");
  });
});

describe("clearAbandonedCarts: limits", () => {
  it("never touches a cart from the last hour, a counted pledge or a saved card", async () => {
    state.rows = [
      cart({ id: "fresh", createdAt: new Date(Date.now() - 10 * 60 * 1000) }),
      cart({ id: "counted", confirmationEmailSent: true }),
      cart({ id: "dcCard", divinityCoinPaymentMethodId: "pm_1", chargedImmediately: false }),
      cart({ id: "whopCard", paymentProcessor: "WHOP", whopPaymentMethodId: "pm_2", chargedImmediately: false }),
      cart({ id: "paypal", paymentProcessor: "PAYPAL" }),
    ];
    const r = await clearAbandonedCarts({ source: "test" });
    expect(r.found).toBe(0);
    expect(state.rows).toHaveLength(5);
  });

  it("a preview changes nothing", async () => {
    state.rows = [cart({ id: "a" }), cart({ id: "b", divinityCoinCheckoutSessionId: "cs_1" })];
    const r = await clearAbandonedCarts({ dryRun: true, source: "test" });
    expect(r.dryRun).toBe(true);
    expect(r.deleted).toBe(1);
    expect(r.retired).toBe(1);
    expect(state.rows).toHaveLength(2);
    expect(find("b")?.status).toBe("PENDING");
    expect(state.addonDeletes).toEqual([]);
  });

  it("checks a bounded number with the processor per run and carries on from where it stopped", async () => {
    state.rows = Array.from({ length: 45 }, (_, i) =>
      cart({ id: `c${i}`, divinityCoinCheckoutSessionId: `cs_${i}`, createdAt: new Date(Date.now() - (100 - i) * HOURS) })
    );
    const first = await clearAbandonedCarts({ source: "test" });
    expect(first.retired).toBe(40);
    expect(first.remaining).toBe(5);
    expect(lookupDcPledgePayment).toHaveBeenCalledTimes(40);

    const second = await clearAbandonedCarts({ source: "test", skipIds: first.examinedIds });
    expect(second.retired).toBe(5);
    expect(second.remaining).toBe(0);
    expect(state.rows.every((r) => r.status === "FAILED")).toBe(true);
  });
});
