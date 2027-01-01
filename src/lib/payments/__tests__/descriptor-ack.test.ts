import { describe, expect, it } from "vitest";
import {
  descriptorTermsFor,
  descriptorTypedMatches,
  normalizeDescriptorTyped,
  pickDescriptorProcessor,
} from "../descriptor-ack";

describe("descriptorTypedMatches", () => {
  it("accepts the exact value and any casing", () => {
    expect(descriptorTypedMatches("DivinityPay")).toBe(true);
    expect(descriptorTypedMatches("DIVINITYPAY")).toBe(true);
    expect(descriptorTypedMatches("divinitypay")).toBe(true);
    expect(descriptorTypedMatches("Divinitypay")).toBe(true);
  });

  it("ignores what phone keyboards add on their own", () => {
    expect(descriptorTypedMatches("Divinity Pay")).toBe(true);
    expect(descriptorTypedMatches("Divinity Pay.")).toBe(true);
    expect(descriptorTypedMatches(" DivinityPay ")).toBe(true);
    expect(descriptorTypedMatches("Divinity-Pay")).toBe(true);
    expect(descriptorTypedMatches("Divinity’Pay")).toBe(true);
  });

  it("rejects something else", () => {
    expect(descriptorTypedMatches("")).toBe(false);
    expect(descriptorTypedMatches("Divinity")).toBe(false);
    expect(descriptorTypedMatches("DivinityPal")).toBe(false);
    expect(descriptorTypedMatches("Divinity Pays")).toBe(false);
    expect(descriptorTypedMatches("DivinityCoin")).toBe(false);
  });
});

describe("normalizeDescriptorTyped", () => {
  it("keeps letters only, lowercased", () => {
    expect(normalizeDescriptorTyped(" Di-vinity Pay. ")).toBe("divinitypay");
  });
});

describe("descriptorTermsFor", () => {
  it("names the statement the processor really produces", () => {
    expect(descriptorTermsFor("DIVINITYCOIN").descriptor).toBe("DIVINITYPAY");
    expect(descriptorTermsFor("WHOP").descriptor).toBe("WHOP*INDIECF");
    expect(descriptorTermsFor("WHOP").statement).toContain("WHOP*INDIECF");
    expect(descriptorTermsFor("WHOP").statement).not.toContain("DIVINITYPAY");
  });

  it("falls back to Divinity Payments for anything else", () => {
    expect(descriptorTermsFor(null).processor).toBe("DIVINITYCOIN");
    expect(descriptorTermsFor("STRIPE").processor).toBe("DIVINITYCOIN");
  });

  it("checks what was typed against the right descriptor", () => {
    const whop = descriptorTermsFor("WHOP");
    expect(descriptorTypedMatches("WHOP INDIECF", whop)).toBe(true);
    expect(descriptorTypedMatches("whop*indiecf", whop)).toBe(true);
    expect(descriptorTypedMatches("WhopIndieCF", whop)).toBe(true);
    expect(descriptorTypedMatches("DivinityPay", whop)).toBe(false);
    expect(descriptorTypedMatches("INDIECF", whop)).toBe(false);
    expect(descriptorTypedMatches("WHOP INDIECF", descriptorTermsFor("DIVINITYCOIN"))).toBe(false);
  });
});

describe("pickDescriptorProcessor", () => {
  const base = { pledgeProcessor: "DIVINITYCOIN", pledgeIsPlaced: false, upchargeProcessor: "WHOP" };

  it("uses the pledge's own processor for a new pledge", () => {
    expect(pickDescriptorProcessor({ ...base, surface: "checkout" })).toBe("DIVINITYCOIN");
    expect(pickDescriptorProcessor({ ...base, surface: "checkout", pledgeProcessor: "WHOP" })).toBe("WHOP");
  });

  it("uses where new charges go for extra money on an existing order", () => {
    expect(pickDescriptorProcessor({ ...base, surface: "checkout", pledgeIsPlaced: true })).toBe("WHOP");
    expect(pickDescriptorProcessor({ ...base, surface: "top-up", pledgeIsPlaced: true })).toBe("WHOP");
    expect(pickDescriptorProcessor({ ...base, surface: "survey-addons", pledgeIsPlaced: true })).toBe("WHOP");
  });

  it("uses the pledge's processor when its saved card is charged", () => {
    expect(pickDescriptorProcessor({ ...base, surface: "order-lock", pledgeIsPlaced: true })).toBe("DIVINITYCOIN");
  });

  it("is always Divinity Payments on the complete-with-dc page", () => {
    expect(
      pickDescriptorProcessor({ ...base, surface: "complete-with-dc", pledgeProcessor: "WHOP", pledgeIsPlaced: true })
    ).toBe("DIVINITYCOIN");
  });
});
