import { describe, expect, it } from "vitest";
import { descriptorTypedMatches, normalizeDescriptorTyped } from "../descriptor-ack";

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
