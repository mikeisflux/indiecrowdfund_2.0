import { describe, it, expect } from "vitest";
import {
  parseCsv,
  parseKickstarterBackerReport,
  backerQualifies,
  normalizeBackerNumber,
  skuTokens,
  filesForBacker,
  readFileRules,
  pledgeUnpaid,
} from "../kickstarter-backer-report";

const HEADER =
  'Backer Number,Backer UID,Backer Name,Email,Reward Title,Backing Minimum,Reward ID,Bonus Support,Pledge Amount,Pledged At (UTC),Late Pledge,Fulfillment Status,Pledged Status,Notes,[Addon: 11362876] Digital PDF,[Addon: 11363397] Digital Puppet #1 Catch up,[Addon: 11362878] Digital Deluxe PDF,P2-D,P1-D,P2-DD,Survey Response (UTC),P1D SKU,P1D Count,P2D SKU,P2D Count,P2DD SKU,P2DD Count,"If you have any feedback for us, please let me know here!",Pledge Total Refunded';

const ROWS = [
  '2,748277998,John Averette Jr.,Indubudably@hotmail.com,Digital Deluxe PDF,$25.00,11350986,$0.00,$25.00,"2026/08/18, 22:25",false,Not provided,collected,,0,0,0,0,0,0,"2026/10/06, 23:39",P1D,0,P2D,0,P2DD,1,,$0.00',
  '14,382776599,Jesse Tsao,oakleylord@hotmail.com,Digital PDF,$30.00,11350972,$0.00,$30.00,"2026/08/19, 03:08",false,Not provided,collected,,0,1,0,0,1,0,"2026/10/07, 02:55",P1D,1,P2D,1,P2DD,0,"Love it,\nthanks ""a lot""",$0.00',
  ',,Broken Row,,Digital PDF,,,,,,,,,,0,0,0,0,0,0,,P1D,0,P2D,0,P2DD,0,,',
  '14,382776599,Duplicate,dup@example.com,Digital PDF,$15.00,,,$15.00,,false,,collected,,0,0,0,0,0,0,,P1D,0,P2D,1,P2DD,0,,',
];

describe("parseCsv", () => {
  it("handles quoted commas, doubled quotes and newlines inside quotes", () => {
    const rows = parseCsv('a,"b,c","say ""hi""","line1\nline2"\r\n1,2,3,4\n');
    expect(rows).toEqual([
      ["a", "b,c", 'say "hi"', "line1\nline2"],
      ["1", "2", "3", "4"],
    ]);
  });

  it("strips a UTF-8 BOM", () => {
    expect(parseCsv("﻿x,y\n1,2")[0]).toEqual(["x", "y"]);
  });
});

describe("parseKickstarterBackerReport", () => {
  const report = parseKickstarterBackerReport([HEADER, ...ROWS].join("\n"));

  it("keeps one row per backer number and skips rows without one", () => {
    expect(report.backers.map((b) => b.backerNumber)).toEqual(["2", "14"]);
    expect(report.skipped).toBe(2);
  });

  it("lower-cases email and reads the pledge columns", () => {
    const john = report.backers[0];
    expect(john.email).toBe("indubudably@hotmail.com");
    expect(john.backerUid).toBe("748277998");
    expect(john.rewardTitle).toBe("Digital Deluxe PDF");
    expect(john.pledgeAmount).toBe(25);
    expect(john.pledgedStatus).toBe("collected");
  });

  it("collects reward, add-ons, short SKU columns and SKU/Count pairs with count > 0", () => {
    const jesse = report.backers[1];
    const skus = jesse.items.map((i) => i.sku).sort();
    // "P1-D" (short column) and "P1D" (SKU/Count pair) are the same key, so one item.
    expect(skus).toEqual(["P1-D", "P2D", "addon:11363397", "reward"].sort());
    expect(jesse.items.find((i) => i.sku === "addon:11363397")?.label).toBe("Digital Puppet #1 Catch up");
    expect(jesse.items.find((i) => i.sku === "reward")?.label).toBe("Digital PDF");
    // Same item through two columns keeps the larger count rather than doubling.
    expect(jesse.items.find((i) => i.sku === "P1-D")?.count).toBe(1);
  });

  it("summarises how many backers hold each item", () => {
    const p2dd = report.itemSummary.find((i) => i.sku === "P2DD");
    expect(p2dd?.backers).toBe(1);
    const reward = report.itemSummary.find((i) => i.sku === "reward");
    expect(reward?.backers).toBe(2);
  });

  it("refuses a file without a Backer Number column", () => {
    expect(() => parseKickstarterBackerReport("Email,Name\na@b.c,A")).toThrow(/Backer Number/);
  });
});

describe("backerQualifies", () => {
  const report = parseKickstarterBackerReport([HEADER, ...ROWS].join("\n"));
  const john = report.backers[0]; // Deluxe only
  const jesse = report.backers[1]; // Digital PDF + Puppet #1 catch-up

  it("matches SKUs ignoring case and punctuation", () => {
    expect(backerQualifies(john, ["p2-dd"])).toBe(true);
    expect(backerQualifies(john, ["P2D"])).toBe(false);
    expect(backerQualifies(jesse, ["P2D", "P2DD"])).toBe(true);
  });

  it("matches add-on labels and reward titles", () => {
    expect(backerQualifies(jesse, ["Digital Puppet #1 Catch up"])).toBe(true);
    expect(backerQualifies(john, ["Digital Deluxe PDF"])).toBe(true);
    expect(backerQualifies(john, ["Digital Puppet #1 Catch up"])).toBe(false);
  });

  it("treats an empty qualifying list as 'any backer'", () => {
    expect(backerQualifies(john, [])).toBe(true);
  });
});

describe("normalizeBackerNumber", () => {
  it("keeps digits only", () => {
    expect(normalizeBackerNumber(" #748 ")).toBe("748");
    expect(normalizeBackerNumber("Backer No. 12")).toBe("12");
  });
});

describe("product codes inside names, and per-file rules", () => {
  const backer = (rewardTitle: string | null, labels: string[]) => ({
    rewardTitle,
    items: labels.map((label, i) => ({ sku: `addon:${i}`, label, count: 1 })),
  });

  it("pulls whole product codes out of a longer name", () => {
    expect(skuTokens("Digital Deluxe (DS3-DD)")).toEqual(["DS3DD"]);
    expect(skuTokens("Dead Sexy #1 Digital PDF (DS1-D) (Add-on)")).toEqual(["DS1D"]);
    expect(skuTokens("Art Print of Your Choice Clean SW3-APYCC")).toEqual(["SW3APYCC"]);
    expect(skuTokens("Challenge Coin")).toEqual([]);
  });

  it("matches a code written inside a reward title or add-on name", () => {
    expect(backerQualifies(backer("Digital PDF (DS3-D)", []), ["DS3-D"])).toBe(true);
    expect(backerQualifies(backer(null, ["Dead Sexy #2 Digital Deluxe PDF (DS2-DD)"]), ["DS2-DD"])).toBe(true);
  });

  it("does not let a short code match a longer one", () => {
    expect(backerQualifies(backer("Digital Deluxe (DS3-DD)", []), ["DS3-D"])).toBe(false);
    expect(backerQualifies(backer("Digital Art Print Gallery PDF (DS3-DAG)", []), ["DS3-D"])).toBe(false);
  });

  it("reads SKU columns with a multi-letter series prefix", () => {
    const csv = [
      "Backer Number,Backer Name,Email,Reward Title,DS3-D,DS3-DD,DS1-D",
      "7,A,a@example.com,Digital PDF,1,0,1",
    ].join("\n");
    const r = parseKickstarterBackerReport(csv);
    expect(r.backers[0].items.map((i) => i.sku).sort()).toEqual(["DS1-D", "DS3-D", "reward"]);
  });

  it("gives each backer only the files their pledge covers", () => {
    const rules = [
      { fileId: "std", items: ["DS3-D", "DS3-DD"] },
      { fileId: "deluxe", items: ["DS3-DD"] },
      { fileId: "ds1", items: ["DS1-D"] },
    ];
    const all = ["std", "deluxe", "ds1", "bonus"]; // "bonus" has no rule
    expect(filesForBacker(all, rules, backer("Digital PDF (DS3-D)", []))).toEqual(["std", "bonus"]);
    expect(filesForBacker(all, rules, backer("Digital Deluxe (DS3-DD)", ["Dead Sexy #1 Digital PDF (DS1-D)"]))).toEqual(["std", "deluxe", "ds1", "bonus"]);
    expect(filesForBacker(["std", "deluxe", "ds1"], rules, backer("Cover A (DS3-01)", []))).toEqual([]);
  });

  it("drops malformed rules read from the database", () => {
    expect(readFileRules(null)).toEqual([]);
    expect(readFileRules([{ fileId: "a", items: ["X", 3, ""] }, { fileId: 5 }, "junk"])).toEqual([{ fileId: "a", items: ["X"] }]);
  });
});

describe("pledgeUnpaid", () => {
  it("lets collected, blank and unknown statuses through", () => {
    expect(pledgeUnpaid("collected")).toBe(false);
    expect(pledgeUnpaid(null)).toBe(false);
    expect(pledgeUnpaid("")).toBe(false);
    expect(pledgeUnpaid("pledged")).toBe(false);
  });
  it("blocks pledges Kickstarter never collected", () => {
    expect(pledgeUnpaid("dropped")).toBe(true);
    expect(pledgeUnpaid("Errored")).toBe(true);
    expect(pledgeUnpaid("canceled")).toBe(true);
  });
});
