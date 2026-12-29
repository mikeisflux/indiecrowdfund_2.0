import { describe, it, expect } from "vitest";
import { isDigitalOnlyOrder, surveyNotNeeded } from "../survey-needed";

describe("isDigitalOnlyOrder", () => {
  it("is true for a digital tier with no add-ons or digital add-ons only", () => {
    expect(isDigitalOnlyOrder("NO_SHIPPING", true, [])).toBe(true);
    expect(isDigitalOnlyOrder("NO_SHIPPING", true, ["NO_SHIPPING", "NO_SHIPPING"])).toBe(true);
  });

  it("is true for a no-reward pledge with nothing physical", () => {
    expect(isDigitalOnlyOrder(null, false, [])).toBe(true);
    expect(isDigitalOnlyOrder(undefined, false, ["NO_SHIPPING"])).toBe(true);
  });

  it("is false as soon as anything ships", () => {
    expect(isDigitalOnlyOrder("SELECTED_COUNTRIES", true, [])).toBe(false);
    expect(isDigitalOnlyOrder("NO_SHIPPING", true, ["WORLDWIDE"])).toBe(false);
    expect(isDigitalOnlyOrder(null, false, ["SELECTED_COUNTRIES"])).toBe(false);
    // A tier whose shipping type is unknown is treated as physical.
    expect(isDigitalOnlyOrder(null, true, [])).toBe(false);
  });
});

describe("surveyNotNeeded", () => {
  it("settles a digital-only order once it is fulfilled", () => {
    expect(surveyNotNeeded(true, "SHIPPED")).toBe(true);
    expect(surveyNotNeeded(true, "DELIVERED")).toBe(true);
  });

  it("still needs the survey while the files are undelivered", () => {
    expect(surveyNotNeeded(true, "NOT_STARTED")).toBe(false);
    expect(surveyNotNeeded(true, "IN_PROGRESS")).toBe(false);
    expect(surveyNotNeeded(true, null)).toBe(false);
  });

  it("never settles an order that ships, whatever its status", () => {
    expect(surveyNotNeeded(false, "SHIPPED")).toBe(false);
    expect(surveyNotNeeded(false, "DELIVERED")).toBe(false);
  });
});
