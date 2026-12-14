// Parser for Kickstarter's "Backer Report" CSV export.
//
// The export has a fixed prefix of columns (Backer Number, Backer UID,
// Backer Name, Email, Reward Title, Pledge Amount, Pledged Status, …), one
// "[Addon: <id>] <name>" column per add-on with a quantity, a block of
// short SKU columns (P2-D, P2-DD, …) with 0/1 values, and pairs of
// "<SKU> SKU" / "<SKU> Count" columns from the pledge manager. Free-text
// survey answers can contain commas and newlines inside quotes, so the
// parser is a real state machine rather than a split on commas.

export interface BackerItem {
  /** Stable identifier: the SKU column value, "addon:<id>", or "reward". */
  sku: string;
  /** Human label: add-on name, reward title, or the SKU itself. */
  label: string;
  count: number;
}

export interface ParsedBacker {
  backerNumber: string;
  backerUid: string | null;
  name: string | null;
  email: string | null;
  rewardTitle: string | null;
  pledgeAmount: number | null;
  pledgedStatus: string | null;
  items: BackerItem[];
}

export interface ParsedReport {
  backers: ParsedBacker[];
  /** Rows skipped because they had no usable backer number. */
  skipped: number;
  /** Distinct items across the report with the number of backers holding each. */
  itemSummary: { sku: string; label: string; backers: number }[];
}

/** RFC 4180-ish CSV: quoted fields, doubled quotes, newlines inside quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // strip BOM

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** "P2-DD", "p2 dd" and "P2DD" all compare equal. */
export function normalizeItemKey(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Digits only: "#748", "748 " → "748". */
export function normalizeBackerNumber(s: string): string {
  return s.replace(/\D/g, "");
}

function parseMoney(s: string | undefined): number | null {
  if (!s) return null;
  const n = Number(s.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function parseCount(s: string | undefined): number {
  if (!s) return 0;
  const n = Number(s.trim());
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const ADDON_HEADER = /^\[Addon:\s*(\d+)\]\s*(.+)$/i;
const SHORT_SKU_HEADER = /^[A-Z]\d{1,3}-[A-Z0-9-]+$/i; // P2-D, P1-DAG, P2-MTCYCC

export function parseKickstarterBackerReport(text: string): ParsedReport {
  const rows = parseCsv(text);
  if (rows.length < 2) return { backers: [], skipped: 0, itemSummary: [] };

  const headers = rows[0].map((h) => h.trim());
  const col = (name: string) => headers.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  const iNumber = col("Backer Number");
  const iUid = col("Backer UID");
  const iName = col("Backer Name");
  const iEmail = col("Email");
  const iReward = col("Reward Title");
  const iAmount = col("Pledge Amount");
  const iStatus = col("Pledged Status");
  if (iNumber < 0) {
    throw new Error('This file has no "Backer Number" column. Export the Backer Report from Kickstarter and upload that CSV.');
  }

  // Column roles decided once from the header row.
  const addonCols: { idx: number; id: string; name: string }[] = [];
  const shortSkuCols: number[] = [];
  const skuPairCols: { skuIdx: number; countIdx: number }[] = [];
  headers.forEach((h, idx) => {
    const addon = h.match(ADDON_HEADER);
    if (addon) {
      addonCols.push({ idx, id: addon[1], name: addon[2].trim() });
      return;
    }
    if (/ Count$/i.test(h)) {
      const base = h.replace(/ Count$/i, "");
      const skuIdx = headers.findIndex((x) => x.toLowerCase() === `${base} SKU`.toLowerCase());
      if (skuIdx >= 0) skuPairCols.push({ skuIdx, countIdx: idx });
      return;
    }
    if (SHORT_SKU_HEADER.test(h)) shortSkuCols.push(idx);
  });

  const backers: ParsedBacker[] = [];
  let skipped = 0;
  const seen = new Set<string>();

  for (const r of rows.slice(1)) {
    const backerNumber = normalizeBackerNumber(r[iNumber] ?? "");
    if (!backerNumber || seen.has(backerNumber)) {
      skipped++;
      continue;
    }
    seen.add(backerNumber);

    const items = new Map<string, BackerItem>();
    const add = (sku: string, label: string, count: number) => {
      if (count <= 0) return;
      const key = normalizeItemKey(sku);
      if (!key) return;
      const prev = items.get(key);
      if (prev) prev.count = Math.max(prev.count, count);
      else items.set(key, { sku, label, count });
    };

    const rewardTitle = (r[iReward] ?? "").trim() || null;
    if (rewardTitle) add("reward", rewardTitle, 1);
    for (const a of addonCols) add(`addon:${a.id}`, a.name, parseCount(r[a.idx]));
    for (const idx of shortSkuCols) add(headers[idx], headers[idx], parseCount(r[idx]));
    for (const p of skuPairCols) {
      const sku = (r[p.skuIdx] ?? "").trim();
      if (sku) add(sku, sku, parseCount(r[p.countIdx]));
    }

    backers.push({
      backerNumber,
      backerUid: (iUid >= 0 && (r[iUid] ?? "").trim()) || null,
      name: (iName >= 0 && (r[iName] ?? "").trim()) || null,
      email: (iEmail >= 0 && (r[iEmail] ?? "").trim().toLowerCase()) || null,
      rewardTitle,
      pledgeAmount: iAmount >= 0 ? parseMoney(r[iAmount]) : null,
      pledgedStatus: (iStatus >= 0 && (r[iStatus] ?? "").trim()) || null,
      items: [...items.values()],
    });
  }

  const summary = new Map<string, { sku: string; label: string; backers: number }>();
  for (const b of backers) {
    for (const it of b.items) {
      const key = normalizeItemKey(it.sku);
      const prev = summary.get(key);
      if (prev) prev.backers++;
      else summary.set(key, { sku: it.sku, label: it.label, backers: 1 });
    }
  }

  return {
    backers,
    skipped,
    itemSummary: [...summary.values()].sort((a, b) => b.backers - a.backers || a.label.localeCompare(b.label)),
  };
}

/**
 * Does a backer's pledge include one of the qualifying items? Matches on
 * SKU, label or reward title, ignoring case and punctuation. An empty
 * qualifying list means every imported backer qualifies.
 */
export function backerQualifies(
  backer: { rewardTitle: string | null; items: BackerItem[] },
  qualifyingItems: string[]
): boolean {
  if (qualifyingItems.length === 0) return true;
  const wanted = new Set(qualifyingItems.map(normalizeItemKey).filter(Boolean));
  if (wanted.size === 0) return true;
  if (backer.rewardTitle && wanted.has(normalizeItemKey(backer.rewardTitle))) return true;
  return backer.items.some(
    (it) => it.count > 0 && (wanted.has(normalizeItemKey(it.sku)) || wanted.has(normalizeItemKey(it.label)))
  );
}
