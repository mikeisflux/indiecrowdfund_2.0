import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }));

import { resolveCheckoutProcessor, resolveUpchargeProcessor } from "../processor-policy";

const kia = { paymentProcessor: "DIVINITYCOIN", campaignType: "KEEP_IT_ALL", goalAmount: 500 };
const aon = { paymentProcessor: "DIVINITYCOIN", campaignType: "ALL_OR_NOTHING", goalAmount: 500 };

describe("resolveCheckoutProcessor", () => {
  it("leaves every campaign alone while the switch is off", () => {
    expect(resolveCheckoutProcessor(kia, 0, false)).toBe("DIVINITYCOIN");
    expect(resolveCheckoutProcessor(aon, 900, false)).toBe("DIVINITYCOIN");
    expect(resolveCheckoutProcessor({ paymentProcessor: "WHOP" }, 0, false)).toBe("WHOP");
  });

  it("sends a Keep It All Divinity campaign to Whop", () => {
    expect(resolveCheckoutProcessor(kia, 0, true)).toBe("WHOP");
  });

  it("sends an All-or-Nothing campaign to Whop once it is funded", () => {
    expect(resolveCheckoutProcessor(aon, 500, true)).toBe("WHOP");
    expect(resolveCheckoutProcessor(aon, 1172, true)).toBe("WHOP");
  });

  it("keeps an unfunded All-or-Nothing campaign saving cards until Whop can", () => {
    expect(resolveCheckoutProcessor(aon, 499, true, false)).toBe("DIVINITYCOIN");
    expect(resolveCheckoutProcessor(aon, 499, true, true)).toBe("WHOP");
  });

  it("never touches campaigns on other processors", () => {
    for (const p of ["WHOP", "PAYPAL", "PAYPAL_CONNECT", "STRIPE", "NMI"]) {
      expect(resolveCheckoutProcessor({ paymentProcessor: p, campaignType: "KEEP_IT_ALL", goalAmount: 1 }, 5, true)).toBe(p);
    }
  });

  it("treats a missing goal as not yet funded", () => {
    expect(resolveCheckoutProcessor({ paymentProcessor: "DIVINITYCOIN", campaignType: "ALL_OR_NOTHING" }, 1e9, true, false)).toBe("DIVINITYCOIN");
  });
});

describe("resolveUpchargeProcessor", () => {
  it("moves Divinity upcharges to Whop only when the switch is on", () => {
    expect(resolveUpchargeProcessor("DIVINITYCOIN", false)).toBe("DIVINITYCOIN");
    expect(resolveUpchargeProcessor("DIVINITYCOIN", true)).toBe("WHOP");
    expect(resolveUpchargeProcessor("PAYPAL", true)).toBe("PAYPAL");
    expect(resolveUpchargeProcessor(null, true)).toBe("STRIPE");
  });
});
