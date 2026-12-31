import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }));

import { suggestFileRules, generatePullInCode, fileDisplayName, titleAcronym, nameKey } from "../backer-pull-in";

const files = [
  { id: "std", name: "Dead Sexy 3 Digital.pdf", linkedTitles: ["Digital PDF (DS3-D)", "Dead Sexy #3 Digital PDF (DS3-D) (Add-on)"] },
  { id: "deluxe", name: "Dead Sexy 3 Digital Deluxe.pdf", linkedTitles: ["Digital Deluxe (DS3-DD)", "Dead Sexy #3 Digital Deluxe (DS3-DD) (Add-on)"] },
  { id: "dag", name: "DS3-DAG.pdf", linkedTitles: [] },
  { id: "ds1", name: "Dead Sexy Digital PDF.pdf", linkedTitles: ["Dead Sexy #1 Digital PDF (DS1-D) (Add-on)"] },
  { id: "orphan", name: "Bonus wallpaper.zip", linkedTitles: [] },
];

describe("suggestFileRules", () => {
  it("matches Kickstarter SKU columns to files through the rewards that deliver them", () => {
    const items = [
      { sku: "DS3D", label: "DS3D", backers: 12 },
      { sku: "DS3DD", label: "DS3DD", backers: 9 },
      { sku: "DS3-DAG", label: "DS3-DAG", backers: 3 },
      { sku: "DS1D", label: "DS1D", backers: 2 },
      { sku: "DS3-01", label: "DS3-01", backers: 40 },
    ];
    const rules = new Map(suggestFileRules(files, items).map((r) => [r.fileId, r.items]));
    expect(rules.get("std")).toEqual(["DS3D"]);
    expect(rules.get("deluxe")).toEqual(["DS3DD"]);
    expect(rules.get("dag")).toEqual(["DS3-DAG"]);
    expect(rules.get("ds1")).toEqual(["DS1D"]);
  });

  it("matches add-on and reward names when the export carries no SKU for them", () => {
    const items = [
      { sku: "reward", label: "Digital PDF", backers: 5 },
      { sku: "addon:11", label: "Digital Deluxe (DS3-DD)", backers: 4 },
      { sku: "addon:12", label: "Dead Sexy #1 Digital PDF", backers: 1 },
    ];
    const rules = new Map(suggestFileRules(files, items).map((r) => [r.fileId, r.items]));
    expect(rules.get("std")).toEqual(["Digital PDF"]);
    expect(rules.get("deluxe")).toEqual(["Digital Deluxe (DS3-DD)"]);
    expect(rules.get("ds1")).toEqual(["Dead Sexy #1 Digital PDF"]);
  });

  it("never matches the standard file to deluxe or gallery items", () => {
    const items = [
      { sku: "DS3DD", label: "DS3DD", backers: 9 },
      { sku: "DS3-DAG", label: "DS3-DAG", backers: 3 },
    ];
    const rules = new Map(suggestFileRules(files, items).map((r) => [r.fileId, r.items]));
    expect(rules.has("std")).toBe(false);
  });

  it("leaves a file nothing matches without a rule", () => {
    const rules = suggestFileRules(files, [{ sku: "DS3D", label: "DS3D", backers: 1 }]);
    expect(rules.find((r) => r.fileId === "orphan")).toBeUndefined();
  });
});

describe("generatePullInCode", () => {
  it("builds a readable code from the campaign slug", () => {
    const code = generatePullInCode("dead-sexy-3");
    expect(code).toMatch(/^DEADSEXY3-KS-[A-HJ-NP-Z2-9]{4}$/);
  });
});

describe("fileDisplayName", () => {
  it("uses the file name without its extension", () => {
    expect(fileDisplayName("Dead Sexy 3 Digital Deluxe.pdf", ["Digital Deluxe (DS3-DD)"])).toBe("Dead Sexy 3 Digital Deluxe");
  });

  it("borrows a reward title when the file is named after its product code", () => {
    expect(fileDisplayName("DS3-DAG.pdf", ["Dead Sexy #3 Digital Art Print Gallery PDF (DS3-DAG) (Add-on)", "Digital Art Print Gallery PDF (DS3-DAG)"])).toBe("Digital Art Print Gallery PDF (DS3-DAG)");
    expect(fileDisplayName("DS3-DAG.pdf", [])).toBe("DS3-DAG");
  });
});

// Real shapes: a campaign whose rewards carry no product codes, imported
// from a Kickstarter export that has SKU columns, reward titles and add-ons.
describe("suggestFileRules on a campaign without codes in its reward names", () => {
  const p2Files = [
    { id: "p2", name: "Puppet #2 Digital PDF.pdf", linkedTitles: ["Puppet #2 Digital PDF (Add-on)", "Puppet #2 Digital PDF"] },
    { id: "p2dd", name: "Puppet #2 Digital Deluxe PDF.pdf", linkedTitles: ["Puppet #2 Digital Deluxe PDF (Add-on)", "Puppet #2 Digital Deluxe PDF"] },
    { id: "p2dag", name: "P2-DAG.pdf", linkedTitles: ["Puppet #2 Digital Art Print Gallery (Add-on)", "Puppet #2 Digital Art Print Gallery"] },
    { id: "p1", name: "Puppet #1 Digital.pdf", linkedTitles: ["Puppet #1 Digital PDF"] },
    { id: "p1dd", name: "Puppet #1 Digital Deluxe.pdf", linkedTitles: ["Puppet #1 Digital Deluxe PDF"] },
    { id: "p1dag", name: "Puppet #1 Digital Art Print Gallery.pdf", linkedTitles: ["Puppet #1 Digital Art Print Gallery"] },
  ];
  const p2Items = [
    { sku: "reward", label: "Digital Deluxe PDF", backers: 20 },
    { sku: "P2DD", label: "P2DD", backers: 20 },
    { sku: "P2D", label: "P2D", backers: 14 },
    { sku: "reward", label: "Digital PDF", backers: 14 },
    { sku: "P1-D", label: "P1-D", backers: 5 },
    { sku: "addon:11363399", label: "Digital Deluxe P1-DD Puppet #1 Catch up", backers: 5 },
    { sku: "addon:11363397", label: "Digital Puppet #1 Catch up", backers: 5 },
    { sku: "P1-DD", label: "P1-DD", backers: 5 },
  ];
  const rules = new Map(suggestFileRules(p2Files, p2Items, "Puppet #2").map((r) => [r.fileId, r.items]));

  it("matches this campaign's own book by initials and by reward name", () => {
    expect(rules.get("p2")).toEqual(["P2D", "Digital PDF"]);
    expect(rules.get("p2dd")).toEqual(["Digital Deluxe PDF", "P2DD"]);
  });

  it("matches an earlier issue only to that issue's items", () => {
    expect(rules.get("p1")).toEqual(["P1-D"]);
    expect(rules.get("p1dd")).toEqual(["Digital Deluxe P1-DD Puppet #1 Catch up", "P1-DD"]);
  });

  it("leaves files no backer has an item for unmatched", () => {
    expect(rules.has("p2dag")).toBe(false);
    expect(rules.has("p1dag")).toBe(false);
  });
});

describe("suggestFileRules does not confuse issues of one series", () => {
  const ds3 = [
    { id: "ds3", name: "Dead Sexy 3 Digital.pdf", linkedTitles: ["Dead Sexy #3 Digital PDF (DS3-D) (Add-on)", "Digital PDF (DS3-D)"] },
    { id: "ds1", name: "Dead Sexy Digital PDF.pdf", linkedTitles: ["Dead Sexy #1 Digital PDF (DS1-D) (Add-on)"] },
    { id: "ds2", name: "Dead Sexy #2 Digital.pdf", linkedTitles: ["Dead Sexy #2 Digital PDF (DS2-D) (Add-on)"] },
    { id: "smtg", name: "Dead Sexy 3 SMTG.zip", linkedTitles: ["Shakamike Test Gallery PDF (DS3-SMTG)"] },
  ];
  const items = [
    { sku: "reward", label: "Digital PDF", backers: 30 },
    { sku: "DS3D", label: "DS3D", backers: 30 },
    { sku: "DS1-D", label: "DS1-D", backers: 4 },
    { sku: "DS2-D", label: "DS2-D", backers: 6 },
    { sku: "DS3-SMTG", label: "DS3-SMTG", backers: 3 },
    { sku: "addon:1", label: "Dead Sexy Digital PDF", backers: 4 },
  ];
  const rules = new Map(suggestFileRules(ds3, items, "Dead Sexy 3").map((r) => [r.fileId, r.items]));

  it("gives the campaign's reward title only to the campaign's own book", () => {
    expect(rules.get("ds3")).toEqual(["Digital PDF", "DS3D"]);
    expect(rules.get("ds1")).toEqual(["DS1-D"]);
    expect(rules.get("ds2")).toEqual(["DS2-D"]);
    expect(rules.get("smtg")).toEqual(["DS3-SMTG"]);
  });
});

describe("titleAcronym and nameKey", () => {
  it("builds the initials creators use as SKUs", () => {
    expect(titleAcronym("Puppet #2 Digital Deluxe PDF (Add-on)")).toBe("P2DD");
    expect(titleAcronym("Dead Sexy 3 Digital.pdf")).toBe("DS3D");
    expect(titleAcronym("Digital PDF")).toBe("");
  });
  it("drops the campaign name only when it is spelled out in full", () => {
    expect(nameKey("Puppet #2 Digital PDF", "Puppet #2")).toBe("digital");
    expect(nameKey("Digital PDF", "Puppet #2")).toBe("digital");
    expect(nameKey("Puppet #1 Digital PDF", "Puppet #2")).toBe("1 digital puppet");
    expect(nameKey("Dead Sexy Digital PDF", "Dead Sexy 3")).toBe("dead digital sexy");
  });
});
