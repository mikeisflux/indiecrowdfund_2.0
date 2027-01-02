import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A Whop checkout that was paid must be recorded even when the backer's
 * browser never reported back, and a backer must never end up with two
 * counted pledges for two charges.
 */

interface Row {
  id: string;
  userId: string;
  projectId: string;
  paymentProcessor: string;
  status: string;
  amount: number;
  createdAt: Date;
  deletedAt: Date | null;
  confirmationEmailSent: boolean;
  chargedImmediately: boolean;
  whopCheckoutId: string | null;
  whopPaymentId: string | null;
  whopPaymentMethodId: string | null;
  lastFailureReason: string | null;
  rewardId: string | null;
  metadata: Record<string, unknown> | null;
  shippingAddress: null;
}

const state = vi.hoisted(() => ({
  rows: [] as Row[],
  raised: 0,
  backers: 0,
  emails: [] as string[],
  alerts: [] as string[],
}));

function matches(r: Row, where: Record<string, unknown>): boolean {
  for (const [key, want] of Object.entries(where)) {
    if (key === "OR") {
      if (!(want as Record<string, unknown>[]).some((w) => matches(r, w))) return false;
      continue;
    }
    const have = (r as unknown as Record<string, unknown>)[key];
    if (want && typeof want === "object" && !(want instanceof Date)) {
      const w = want as { not?: unknown; in?: unknown[]; gte?: Date; lt?: Date };
      if ("not" in w && have === w.not) return false;
      if (w.in && !w.in.includes(have)) return false;
      if (w.gte && !((have as Date) >= w.gte)) return false;
      if (w.lt && !((have as Date) < w.lt)) return false;
    } else if (have !== want) {
      return false;
    }
  }
  return true;
}

vi.mock("@/lib/db", () => ({
  db: {
    pledge: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        state.rows
          .filter((r) => matches(r, where))
          .map((r) => ({ ...r, user: { email: `${r.userId}@example.com` }, project: { title: "Calendar" } }))
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        const r = state.rows.find((row) => matches(row, where));
        if (!r) return null;
        return {
          ...r,
          project: { id: r.projectId, title: "Calendar", slug: "cal", imageUrl: null, currency: "USD", goalAmount: 1000, creatorId: "creator", creator: { vanityUrl: "v" } },
          user: { id: r.userId, email: `${r.userId}@example.com`, name: "Backer" },
          reward: null,
          addons: [],
        };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = state.rows.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      }),
    },
    project: {
      update: vi.fn(async ({ data }: { data: { currentAmount: { increment: number } } }) => {
        state.raised += data.currentAmount.increment;
        state.backers += 1;
        return { currentAmount: state.raised, goalAmount: 1000 };
      }),
    },
    emailLog: { create: vi.fn(async () => ({})) },
  },
}));

vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { logger: l };
});
vi.mock("@/lib/payments/rewards", () => ({
  claimRewardSlot: vi.fn(async () => {}),
  claimAddonSlots: vi.fn(async () => {}),
  assignBackerNumber: vi.fn(async () => 7),
}));
vi.mock("@/lib/notifications", () => ({
  notifyPledgeReceived: vi.fn(async () => {}),
  notifyProjectFunded: vi.fn(async () => {}),
}));
vi.mock("@/lib/email", () => ({
  isEmailTypeEnabled: vi.fn(async () => true),
  sendPledgeConfirmationEmail: vi.fn(async (to: string) => {
    state.emails.push(to);
  }),
}));
vi.mock("@/lib/admin-alerts", () => ({
  alertAdmins: vi.fn(async (input: { message: string }) => {
    state.alerts.push(input.message);
    return { notified: 1, emailed: 1, throttled: false };
  }),
}));

const resolveWhopSavedCard = vi.fn();
vi.mock("@/lib/payments/whop/saved-cards", () => ({
  resolveWhopSavedCard: (...a: unknown[]) => resolveWhopSavedCard(...a),
}));
const commitWhopPledge = vi.fn();
vi.mock("@/lib/payments/whop/commit-pledge", () => ({
  commitWhopPledge: (...a: unknown[]) => commitWhopPledge(...a),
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

import {
  classifyWhopPayment,
  settleWhopCarts,
  sweepWhopCarts,
  WHOP_REFUNDED_REASON,
} from "@/lib/payments/whop/paid-carts";

function cart(over: Partial<Row> & { id: string }): Row {
  return {
    userId: "edwin",
    projectId: "calendar",
    paymentProcessor: "WHOP",
    status: "PENDING",
    amount: 44,
    createdAt: new Date(Date.now() - 20 * 60 * 1000),
    deletedAt: null,
    confirmationEmailSent: false,
    chargedImmediately: true,
    whopCheckoutId: `ch_${over.id}`,
    whopPaymentId: null,
    whopPaymentMethodId: null,
    lastFailureReason: null,
    rewardId: null,
    metadata: null,
    shippingAddress: null,
    ...over,
  };
}
const find = (id: string) => state.rows.find((r) => r.id === id)!;
const paid = (id: string, over: Record<string, unknown> = {}) => ({
  id: `pay_${id}`,
  status: "paid",
  substatus: "succeeded",
  total: 44,
  checkout_configuration_id: `ch_${id}`,
  metadata: { pledgeId: id },
  ...over,
});

beforeEach(() => {
  state.rows = [];
  state.raised = 0;
  state.backers = 0;
  state.emails = [];
  state.alerts = [];
  whop.payments = [];
  whop.fail = false;
  resolveWhopSavedCard.mockReset();
  commitWhopPledge.mockReset();
});

describe("classifyWhopPayment", () => {
  it("tells paid, in flight and refunded apart", () => {
    expect(classifyWhopPayment({ status: "paid", substatus: "succeeded" })).toBe("paid");
    expect(classifyWhopPayment({ status: "paid", substatus: "partially_refunded", total: 44, refunded_amount: 10 })).toBe("paid");
    expect(classifyWhopPayment({ status: "paid", substatus: "refunded" })).toBe("refunded");
    expect(classifyWhopPayment({ status: "paid", substatus: "succeeded", total: 44, refunded_amount: 44, refunded_at: "2027-01-02" })).toBe("refunded");
    expect(classifyWhopPayment({ status: "pending", substatus: "pending" })).toBe("in_flight");
    expect(classifyWhopPayment({ status: "open", substatus: "incomplete" })).toBe("none");
    expect(classifyWhopPayment({ status: "draft", substatus: "drafted" })).toBe("none");
  });
});

describe("settleWhopCarts", () => {
  it("records a paid checkout the browser never reported, once", async () => {
    state.rows = [cart({ id: "a" })];
    whop.payments = [paid("a")];

    const first = await settleWhopCarts({ source: "test" });
    expect(first.completed).toEqual(["a"]);
    expect(find("a").status).toBe("COMPLETED");
    expect(find("a").confirmationEmailSent).toBe(true);
    expect(find("a").whopPaymentId).toBe("pay_a");
    expect(state.raised).toBe(44);
    expect(state.emails).toEqual(["edwin@example.com"]);

    const second = await settleWhopCarts({ source: "test" });
    expect(second.completed).toEqual([]);
    expect(state.raised).toBe(44);
    expect(state.backers).toBe(1);
  });

  it("finds the payment by pledge id when the checkout id is not on it", async () => {
    state.rows = [cart({ id: "a" })];
    whop.payments = [paid("a", { checkout_configuration_id: null })];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.completed).toEqual(["a"]);
  });

  it("does not count a second charge as a second pledge, and reports it", async () => {
    // What happened: two payments the site never heard about, then a third
    // that was recorded.
    state.rows = [
      cart({ id: "first" }),
      cart({ id: "second" }),
      cart({ id: "third", status: "COMPLETED", confirmationEmailSent: true, whopPaymentId: "pay_third" }),
    ];
    whop.payments = [paid("first"), paid("second"), paid("third")];

    const r = await sweepWhopCarts("test");
    expect(r.completed).toEqual([]);
    expect(r.duplicates.map((d) => d.pledgeId).sort()).toEqual(["first", "second"]);
    expect(r.duplicates[0].duplicateOf).toBe("third");
    expect(find("first").status).toBe("PENDING");
    expect(find("first").confirmationEmailSent).toBe(false);
    expect((find("first").metadata as { duplicatePayment: { paymentId: string } }).duplicatePayment.paymentId).toBe("pay_first");
    expect(state.raised).toBe(0);
    expect(state.emails).toEqual([]);
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0]).toContain("pay_first");
    expect(state.alerts[0]).toContain("pay_second");
  });

  it("records only one of two paid carts when neither was recorded", async () => {
    state.rows = [cart({ id: "first" }), cart({ id: "second" })];
    whop.payments = [paid("first"), paid("second")];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.completed).toHaveLength(1);
    expect(r.duplicates).toHaveLength(1);
    expect(state.backers).toBe(1);
  });

  it("closes a cart once its payment was refunded, and never counts it", async () => {
    state.rows = [cart({ id: "a" })];
    whop.payments = [paid("a", { substatus: "refunded", refunded_amount: 44, refunded_at: "2027-01-02" })];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.refunded).toEqual(["a"]);
    expect(find("a").status).toBe("FAILED");
    expect(find("a").lastFailureReason).toBe(WHOP_REFUNDED_REASON);
    expect(state.raised).toBe(0);
  });

  it("leaves an unpaid or still-processing cart alone", async () => {
    state.rows = [cart({ id: "unpaid" }), cart({ id: "slow" })];
    whop.payments = [paid("slow", { status: "pending", substatus: "pending" }), { id: "pay_x", status: "open", checkout_configuration_id: "ch_unpaid" }];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.unpaid).toEqual(["unpaid"]);
    expect(r.inFlight).toEqual(["slow"]);
    expect(state.rows.every((row) => row.status === "PENDING")).toBe(true);
  });

  it("does not take an add-on payment for the pledge's own payment", async () => {
    state.rows = [cart({ id: "a" })];
    whop.payments = [{ id: "pay_addon", status: "paid", substatus: "succeeded", metadata: { pledgeId: "a", type: "upcharge" } }];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.completed).toEqual([]);
    expect(r.unpaid).toEqual(["a"]);
  });

  it("changes nothing when Whop cannot be read", async () => {
    whop.fail = true;
    state.rows = [cart({ id: "a" })];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.whopUnreachable).toBe(true);
    expect(find("a").status).toBe("PENDING");
  });

  it("records a cart the cleanup had closed when the payment shows up later", async () => {
    state.rows = [cart({ id: "a", status: "FAILED", lastFailureReason: "Checkout was not completed (abandoned cart cleared)" })];
    whop.payments = [paid("a")];
    const r = await settleWhopCarts({ source: "test" });
    expect(r.completed).toEqual(["a"]);
    expect(find("a").status).toBe("COMPLETED");
    expect(find("a").lastFailureReason).toBeNull();
  });

  it("commits a save-card cart whose card Whop holds", async () => {
    state.rows = [cart({ id: "s", chargedImmediately: false })];
    const card = { setupIntentId: "sint_1", paymentMethodId: "pm_1", memberId: "mber_1", cardBrand: null, cardLast4: null };
    resolveWhopSavedCard.mockResolvedValue({ status: "succeeded", card });
    commitWhopPledge.mockResolvedValue({ ok: true });
    const r = await settleWhopCarts({ source: "test" });
    expect(r.cardsCommitted).toEqual(["s"]);
    expect(commitWhopPledge).toHaveBeenCalledWith({ pledgeId: "s", card, source: "test" });
  });

  it("can be scoped to one backer and campaign", async () => {
    state.rows = [cart({ id: "mine" }), cart({ id: "theirs", userId: "someone" })];
    whop.payments = [paid("mine"), paid("theirs")];
    const r = await settleWhopCarts({ source: "test", userId: "edwin", projectId: "calendar" });
    expect(r.completed).toEqual(["mine"]);
    expect(find("theirs").status).toBe("PENDING");
  });
});
