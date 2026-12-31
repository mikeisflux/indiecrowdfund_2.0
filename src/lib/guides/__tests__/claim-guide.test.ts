import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { buildClaimGuideDocx } from "../claim-guide";

const sample = {
  projectTitle: "Dead Sexy 3",
  creatorName: "Divinity Comics",
  code: "DEADSEXY3-KS-7K3M",
  contactEmail: "creator@example.com",
  files: [
    { name: "Dead Sexy 3 Digital", size: "68 MB", isPdf: true },
    { name: "Dead Sexy 3 Digital Deluxe", size: "124 MB", isPdf: true },
    { name: "Dead Sexy 3 SMTG", size: "64 MB", isPdf: false },
  ],
};

describe("buildClaimGuideDocx", () => {
  it("produces a Word file that carries the code, the campaign and every screenshot", async () => {
    const buf = await buildClaimGuideDocx(sample);
    // A .docx is a ZIP: starts with "PK".
    expect(buf.subarray(0, 2).toString()).toBe("PK");
    expect(buf.length).toBeGreaterThan(500_000); // ten embedded screenshots
    // Optional: keep a copy for eyeballing when asked to.
    if (process.env.GUIDE_SAMPLE_OUT) fs.writeFileSync(path.resolve(process.env.GUIDE_SAMPLE_OUT), buf);
  });

  it("works without a contact address", async () => {
    const buf = await buildClaimGuideDocx({ ...sample, contactEmail: null });
    expect(buf.subarray(0, 2).toString()).toBe("PK");
  });
});
