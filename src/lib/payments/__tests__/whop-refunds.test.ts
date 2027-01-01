import { describe, it, expect, vi, beforeEach } from "vitest";

const retrieve = vi.fn();
const refund = vi.fn();
vi.mock("../whop/config", () => ({ getWhopClient: async () => ({ payments: { retrieve, refund } }) }));
vi.mock("@/lib/logger", () => ({ logger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }));
const refundDcPledge = vi.fn();
vi.mock("@/lib/payments/divinitycoin/pledge-refunds", () => ({ refundDcPledge: (...a: unknown[]) => refundDcPledge(...a) }));

import { refundWhopPledge, withWhopPayment, readWhopPayments, whopRefundOrder } from "../whop/refunds";
import { refundPledgeMoney } from "../refund-pledge";

const pay = (total: number, refunded = 0, refundable = true) => ({ total, refunded_amount: refunded, refundable });

beforeEach(() => {
  retrieve.mockReset();
  refund.mockReset();
  refundDcPledge.mockReset();
  refund.mockResolvedValue({});
});

describe("recording Whop payments", () => {
  it("records once per payment id", () => {
    const a = withWhopPayment(null, { id: "pay_1", amountCents: 1200, kind: "upcharge" });
    const b = withWhopPayment(a, { id: "pay_1", amountCents: 1200, kind: "upcharge" });
    const c = withWhopPayment(b, { id: "pay_2", amountCents: 800, kind: "balance" });
    expect(readWhopPayments(b)).toHaveLength(1);
    expect(readWhopPayments(c).map((p) => p.id)).toEqual(["pay_1", "pay_2"]);
  });

  it("keeps the rest of the metadata and ignores a missing id", () => {
    const m = withWhopPayment({ keep: 1 }, { id: null, amountCents: 5, kind: "upcharge" });
    expect(m).toEqual({ keep: 1 });
  });
});

describe("whopRefundOrder", () => {
  const metadata = { whopPayments: [
    { id: "pay_old", amountCents: 500, kind: "upcharge", at: "1" },
    { id: "pay_ship", amountCents: 800, kind: "balance", at: "2" },
    { id: "pay_new", amountCents: 700, kind: "upcharge", at: "3" },
  ] };
  it("takes the newest extra first and the checkout payment last", () => {
    expect(whopRefundOrder({ pledge: { id: "p", whopPaymentId: "pay_base", metadata } })).toEqual(["pay_new", "pay_ship", "pay_old", "pay_base"]);
  });
  it("leaves shipping alone on an order decrease", () => {
    expect(whopRefundOrder({ pledge: { id: "p", whopPaymentId: "pay_base", metadata }, excludeBalanceCharges: true })).toEqual(["pay_new", "pay_old", "pay_base"]);
  });
  it("skips the checkout payment when another processor holds it", () => {
    expect(whopRefundOrder({ pledge: { id: "p", whopPaymentId: "pay_base", metadata }, extrasOnly: true })).toEqual(["pay_new", "pay_ship", "pay_old"]);
  });
});

describe("refundWhopPledge", () => {
  it("refunds a whole payment without a partial amount", async () => {
    retrieve.mockResolvedValueOnce(pay(45));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata: null }, amountCents: 4500 });
    expect(r).toMatchObject({ success: true, refundedCents: 4500 });
    expect(refund).toHaveBeenCalledWith("pay_base", undefined);
  });

  it("refunds part of a payment", async () => {
    retrieve.mockResolvedValueOnce(pay(65));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata: null }, amountCents: 2000 });
    expect(r.success).toBe(true);
    expect(refund).toHaveBeenCalledWith("pay_base", { partial_amount: 20 });
  });

  it("spreads a refund across payments and caps each at what is left", async () => {
    const metadata = { whopPayments: [{ id: "pay_up", amountCents: 1200, kind: "upcharge", at: "1" }] };
    retrieve.mockResolvedValueOnce(pay(12, 2)).mockResolvedValueOnce(pay(45));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata }, amountCents: 3000 });
    expect(r).toMatchObject({ success: true, refundedCents: 3000 });
    expect(refund).toHaveBeenNthCalledWith(1, "pay_up", { partial_amount: 10 });
    expect(refund).toHaveBeenNthCalledWith(2, "pay_base", { partial_amount: 20 });
  });

  it("reports a shortfall instead of pretending", async () => {
    retrieve.mockResolvedValueOnce(pay(10));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata: null }, amountCents: 2500 });
    expect(r.success).toBe(false);
    expect(r.refundedCents).toBe(1000);
  });

  it("stops and flags uncertainty when Whop gives no answer", async () => {
    retrieve.mockResolvedValueOnce(pay(45));
    refund.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 503 }));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata: null }, amountCents: 4500 });
    expect(r).toMatchObject({ success: false, uncertain: true, refundedCents: 0 });
  });

  it("refunds everything refundable when no amount is given", async () => {
    const metadata = { whopPayments: [{ id: "pay_up", amountCents: 1200, kind: "upcharge", at: "1" }] };
    retrieve.mockResolvedValueOnce(pay(12)).mockResolvedValueOnce(pay(45, 45));
    const r = await refundWhopPledge({ pledge: { id: "p", whopPaymentId: "pay_base", metadata } });
    expect(r).toMatchObject({ success: true, refundedCents: 1200 });
    expect(refund).toHaveBeenCalledTimes(1);
  });
});

describe("refundPledgeMoney", () => {
  const base = { id: "p", userId: "u", divinityCoinPaymentId: "pi_1", whopPaymentId: null as string | null };
  const common = { reason: "r", requestedBy: "user" as const, purpose: "pledge-cancel", description: "d" };

  it("sends a plain Divinity pledge entirely to Divinity", async () => {
    refundDcPledge.mockResolvedValueOnce({ success: true, refundedCents: 4500, refunds: [{ paymentIntentId: "pi_1", amountCents: 4500, refundId: "re_1" }] });
    const r = await refundPledgeMoney({ pledge: { ...base, paymentProcessor: "DIVINITYCOIN", metadata: null }, amountCents: 4500, ...common });
    expect(r).toMatchObject({ success: true, refundedCents: 4500 });
    expect(refund).not.toHaveBeenCalled();
  });

  it("takes Whop add-on money first on a Divinity pledge, then Divinity", async () => {
    const metadata = { whopPayments: [{ id: "pay_up", amountCents: 1200, kind: "upcharge", at: "1" }] };
    retrieve.mockResolvedValueOnce(pay(12));
    refundDcPledge.mockResolvedValueOnce({ success: true, refundedCents: 4500, refunds: [{ paymentIntentId: "pi_1", amountCents: 4500, refundId: "re_1" }] });
    const r = await refundPledgeMoney({ pledge: { ...base, paymentProcessor: "DIVINITYCOIN", metadata }, amountCents: 5700, ...common });
    expect(r).toMatchObject({ success: true, refundedCents: 5700 });
    expect(refund).toHaveBeenCalledWith("pay_up", undefined);
    expect(refundDcPledge.mock.calls[0][0]).toMatchObject({ amountCents: 4500 });
  });

  it("never sends a Whop pledge to Divinity", async () => {
    retrieve.mockResolvedValueOnce(pay(30));
    const r = await refundPledgeMoney({ pledge: { ...base, divinityCoinPaymentId: null, whopPaymentId: "pay_base", paymentProcessor: "WHOP", metadata: null }, amountCents: 3000, ...common });
    expect(r.success).toBe(true);
    expect(refundDcPledge).not.toHaveBeenCalled();
  });

  it("reports what already went back when Divinity then fails", async () => {
    const metadata = { whopPayments: [{ id: "pay_up", amountCents: 1200, kind: "upcharge", at: "1" }] };
    retrieve.mockResolvedValueOnce(pay(12));
    refundDcPledge.mockResolvedValueOnce({ success: false, error: "declined", refundedCents: 0, refunds: [] });
    const r = await refundPledgeMoney({ pledge: { ...base, paymentProcessor: "DIVINITYCOIN", metadata }, amountCents: 5700, ...common });
    expect(r).toMatchObject({ success: false, refundedCents: 1200 });
  });

  it("refuses processors it has no path for", async () => {
    const r = await refundPledgeMoney({ pledge: { ...base, paymentProcessor: "PAYPAL", metadata: null }, amountCents: 100, ...common });
    expect(r).toMatchObject({ success: false, unsupported: true });
  });
});
