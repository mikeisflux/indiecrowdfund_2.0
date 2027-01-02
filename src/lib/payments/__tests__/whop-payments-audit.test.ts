import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { logger: l };
});
vi.mock("@/lib/admin-alerts", () => ({ alertAdmins: vi.fn() }));
vi.mock("@/lib/payments/whop/config", () => ({ getWhopConfig: vi.fn(), getWhopClient: vi.fn() }));
vi.mock("@/lib/payments/whop/saved-cards", () => ({ resolveWhopSavedCard: vi.fn() }));
vi.mock("@/lib/payments/whop/commit-pledge", () => ({ commitWhopPledge: vi.fn() }));
vi.mock("@/lib/payments/rewards", () => ({ claimRewardSlot: vi.fn(), claimAddonSlots: vi.fn(), assignBackerNumber: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ notifyPledgeReceived: vi.fn(), notifyProjectFunded: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendPledgeConfirmationEmail: vi.fn(), isEmailTypeEnabled: vi.fn() }));

import { findUnmatchedWhopPayments, type AuditPledge, type AuditPaymentRow } from "@/lib/payments/whop/payments-audit";

const pledge = (over: Partial<AuditPledge> & { id: string }): AuditPledge => ({
  status: "COMPLETED",
  counted: true,
  whopPaymentId: null,
  deleted: false,
  metadata: {},
  backerEmail: "backer@example.com",
  projectTitle: "Campaign",
  ...over,
});
const paid = (id: string, metadata: Record<string, unknown>, over: Partial<AuditPaymentRow> = {}): AuditPaymentRow => ({
  id,
  status: "paid",
  substatus: "succeeded",
  total: 44,
  metadata,
  ...over,
});
const index = (...rows: AuditPledge[]) => new Map(rows.map((r) => [r.id, r]));
const kinds = (rows: AuditPaymentRow[], pledges: Map<string, AuditPledge>) =>
  findUnmatchedWhopPayments(rows, pledges).map((f) => `${f.kind}:${f.paymentId}`);

describe("findUnmatchedWhopPayments", () => {
  it("passes a payment that is the order's recorded payment", () => {
    expect(kinds([paid("pay_1", { pledgeId: "p1" })], index(pledge({ id: "p1", whopPaymentId: "pay_1" })))).toEqual([]);
    // Older orders were confirmed by the browser and never had the id stamped.
    expect(kinds([paid("pay_1", { pledgeId: "p1" })], index(pledge({ id: "p1" })))).toEqual([]);
  });

  it("reports a payment with no order: no pledge id, an unknown pledge, a deleted cart", () => {
    expect(
      kinds(
        [paid("pay_a", {}), paid("pay_b", { pledgeId: "gone" }), paid("pay_c", { pledgeId: "p1" })],
        index(pledge({ id: "p1", deleted: true }))
      )
    ).toEqual(["no_order:pay_a", "no_order:pay_b", "no_order:pay_c"]);
  });

  it("reports a second payment on an order that another payment already paid", () => {
    expect(kinds([paid("pay_2", { pledgeId: "p1" })], index(pledge({ id: "p1", whopPaymentId: "pay_1" })))).toEqual(["extra_payment:pay_2"]);
  });

  it("reports a paid cart that is still unfinished, but not one the sweep already flagged", () => {
    const cart = pledge({ id: "p1", status: "PENDING", counted: false });
    expect(kinds([paid("pay_1", { pledgeId: "p1" })], index(cart))).toEqual(["not_recorded:pay_1"]);
    const flagged = pledge({ id: "p1", status: "PENDING", counted: false, metadata: { duplicatePayment: { paymentId: "pay_1" } } });
    expect(kinds([paid("pay_1", { pledgeId: "p1" })], index(flagged))).toEqual([]);
  });

  it("reports an add-on payment that was never applied, and passes one that was", () => {
    const applied = pledge({ id: "p1", metadata: { whopPayments: [{ id: "pay_up", amountCents: 800, kind: "balance" }] } });
    expect(kinds([paid("pay_up", { pledgeId: "p1", type: "upcharge" })], index(applied))).toEqual([]);
    expect(kinds([paid("pay_up", { pledgeId: "p1", type: "upcharge" })], index(pledge({ id: "p1", whopPaymentId: "pay_1" })))).toEqual([
      "addon_not_applied:pay_up",
    ]);
  });

  it("reports a full refund the site never heard about, and ignores refunded carts and add-on refunds", () => {
    const refunded = (id: string, metadata: Record<string, unknown>): AuditPaymentRow => ({ id, status: "paid", substatus: "refunded", total: 44, metadata });
    expect(kinds([refunded("pay_1", { pledgeId: "p1" })], index(pledge({ id: "p1", whopPaymentId: "pay_1" })))).toEqual([
      "refund_not_recorded:pay_1",
    ]);
    // The site already shows it refunded.
    expect(kinds([refunded("pay_1", { pledgeId: "p1" })], index(pledge({ id: "p1", status: "REFUNDED", whopPaymentId: "pay_1" })))).toEqual([]);
    // A refunded second charge on a closed cart.
    expect(kinds([refunded("pay_2", { pledgeId: "p2" })], index(pledge({ id: "p2", status: "FAILED", counted: false })))).toEqual([]);
    // A refunded add-on payment does not refund the order.
    expect(kinds([refunded("pay_up", { pledgeId: "p1", type: "upcharge" })], index(pledge({ id: "p1", whopPaymentId: "pay_1" })))).toEqual([]);
  });

  it("ignores payments that never succeeded", () => {
    expect(kinds([{ id: "pay_x", status: "open", metadata: { pledgeId: "nope" } }, { id: "pay_y", status: "pending", metadata: {} }], index())).toEqual([]);
  });

  it("leaves the saved-card charge to the charge job, except a second charge", () => {
    const row = paid("pay_c", { pledgeId: "p1", type: "pledge_charge" });
    expect(kinds([row], index(pledge({ id: "p1", whopPaymentId: "pay_c" })))).toEqual([]);
    expect(kinds([row], index(pledge({ id: "p1", status: "PENDING", counted: true })))).toEqual([]);
    expect(kinds([row], index(pledge({ id: "p1", whopPaymentId: "pay_other" })))).toEqual(["extra_payment:pay_c"]);
  });
});
