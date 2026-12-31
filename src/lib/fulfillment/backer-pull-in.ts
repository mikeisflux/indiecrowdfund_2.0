import { randomBytes } from "crypto";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { normalizeAccessCode } from "@/lib/digital-access";
import {
  normalizeItemKey,
  readFileRules,
  skuTokens,
  type AccessCodeFileRule,
  type BackerItem,
} from "@/lib/fulfillment/kickstarter-backer-report";

const log = logger.child({ module: "backer-pull-in" });

// Kickstarter Digital Backer Pull In.
//
// The creator imports Kickstarter's backer report. From that one action the
// platform works out which Kickstarter item earns which uploaded file,
// creates a single access code for the campaign, and can print a Word guide
// telling backers how to redeem it. A backer types the code and their
// Kickstarter backer number; they receive exactly the files their pledge
// covers. Nothing here needs the creator to build codes by hand.

export const PULL_IN_KIND = "KICKSTARTER_PULL_IN";
export const PULL_IN_SOURCE = "KICKSTARTER";

export interface PullInFile {
  id: string;
  name: string;
  /** Titles of this campaign's rewards / add-ons that deliver the file. */
  linkedTitles: string[];
}

export interface PullInItem {
  sku: string;
  label: string;
  backers: number;
}

// Words that say what format or slot something is, not which product.
const FILLER = new Set(["pdf", "zip", "cbz", "cbr", "epub", "mp3", "file", "files", "the", "a", "an", "of", "and", "add", "on", "addon", "copy"]);

/** Drop "(Add-on)", "(Copy)", "(DS3-D)" and a file extension. */
function bareTitle(title: string): string {
  return title
    .replace(/\((add-?on|copy)\)/gi, " ")
    .replace(/\([A-Z]{1,6}\d{1,3}-[A-Z0-9-]+\)/gi, " ")
    .replace(/\.[a-z0-9]{2,4}$/i, " ");
}

function words(title: string): string[] {
  return bareTitle(title)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** "Digital Deluxe (DS3-DD) (Add-on) (Copy)" → "DIGITALDELUXE". */
function titleBase(title: string): string {
  return normalizeItemKey(bareTitle(title));
}

/**
 * The initials creators use as a SKU: "Puppet #2 Digital Deluxe PDF" →
 * "P2DD", "Dead Sexy 3 Digital" → "DS3D". Numbers are kept whole, format
 * words skipped. Shorter than three characters is too vague to trust.
 */
export function titleAcronym(title: string): string {
  const out = words(title)
    .filter((w) => !FILLER.has(w))
    .map((w) => (/^\d+$/.test(w) ? w : w[0].toUpperCase()))
    .join("");
  return out.length >= 3 ? out : "";
}

/**
 * A name reduced to the words that tell products apart, order ignored:
 * format words go, and so does the campaign's own name when the text spells
 * it out in full ("Puppet #2 Digital PDF" on the Puppet #2 campaign →
 * "digital"). A name that only partly matches the campaign ("Puppet #1
 * Digital", or "Dead Sexy Digital" on Dead Sexy 3) keeps every word, so a
 * different issue of the same series never collapses into this one.
 */
export function nameKey(title: string, projectTitle: string): string {
  let list = words(title).filter((w) => !FILLER.has(w));
  const own = words(projectTitle).filter((w) => !FILLER.has(w));
  if (own.length > 0 && own.every((w) => list.includes(w))) {
    const rest = list.filter((w) => !own.includes(w));
    if (rest.length > 0) list = rest;
  }
  return [...new Set(list)].sort().join(" ");
}

/**
 * Which imported Kickstarter items earn each file. An item is matched when:
 *  - it shares a product code with the file name or with a reward that
 *    delivers the file here ("DS3-DD" in a reward title, "DS3DD" on
 *    Kickstarter);
 *  - its SKU is the initials of the file's reward ("P2DD" for "Puppet #2
 *    Digital Deluxe PDF");
 *  - its name is the reward's name, give or take the campaign name, case,
 *    punctuation and format words ("Digital PDF" for "Puppet #2 Digital
 *    PDF").
 * When a file is linked to rewards, their titles describe it and the file
 * name is only used for product codes; a loosely named upload ("Dead Sexy
 * Digital PDF.pdf" for issue #1) must not be mistaken for this campaign's
 * own book. Deliberately strict: a wrong match hands out a file nobody paid
 * for, while a missed one shows up as "Not matched" for the creator to tick.
 * Files nothing matches get no rule.
 */
export function suggestFileRules(files: PullInFile[], items: PullInItem[], projectTitle = ""): AccessCodeFileRule[] {
  const out: AccessCodeFileRule[] = [];
  const isPseudo = (it: PullInItem) => it.sku === "reward" || it.sku.startsWith("addon:");
  for (const f of files) {
    const described = f.linkedTitles.length > 0 ? f.linkedTitles : [f.name];
    const codeKeys = new Set<string>([...skuTokens(f.name), ...f.linkedTitles.flatMap(skuTokens)]);
    const bareName = normalizeItemKey(f.name.replace(/\.[a-z0-9]{2,4}$/i, ""));
    for (const tname of described) {
      const a = titleAcronym(tname);
      if (a) codeKeys.add(a);
    }
    const nameKeys = new Set<string>(described.map((d) => nameKey(d, projectTitle)).filter(Boolean));
    const picked: string[] = [];
    for (const it of items) {
      const itemCodes = new Set<string>(skuTokens(it.label));
      if (!isPseudo(it)) itemCodes.add(normalizeItemKey(it.sku));
      const byCode = [...itemCodes].some((c) => c.length >= 3 && (codeKeys.has(c) || c === bareName));
      // Only named items (a reward title, an add-on name) are compared by name;
      // a bare SKU column has no name to compare.
      const named = isPseudo(it) || normalizeItemKey(it.label) !== normalizeItemKey(it.sku);
      const byName = named && nameKeys.has(nameKey(it.label, projectTitle));
      if (byCode || byName) {
        // Rules are stored as what the redeem check compares against: the
        // SKU when the item has a real one, otherwise its name.
        picked.push(isPseudo(it) ? it.label : it.sku);
      }
    }
    const unique = [...new Set(picked)];
    if (unique.length > 0) out.push({ fileId: f.id, items: unique });
  }
  return out;
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

/** "dead-sexy-3" → "DEADSEXY3-KS-7K3M". The backer number is the second factor, so the tail can be short. */
export function generatePullInCode(slug: string): string {
  const prefix = normalizeAccessCode(slug).replace(/-/g, "").slice(0, 12) || "ICF";
  const bytes = randomBytes(4);
  let tail = "";
  for (let i = 0; i < 4; i++) tail += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${prefix}-KS-${tail}`;
}

/**
 * What to call a file in front of backers. A file named after its product
 * code ("DS3-DAG.pdf") means nothing to them, so borrow the title of the
 * reward that delivers it; otherwise the file's own name without the
 * extension.
 */
export function fileDisplayName(name: string, linkedTitles: string[]): string {
  const bare = name.replace(/\.[a-z0-9]{2,4}$/i, "").trim();
  const withoutCodes = bare.replace(/\b[A-Z]{1,6}\d{1,3}-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/gi, " ");
  const isJustACode = skuTokens(bare).length > 0 && normalizeItemKey(withoutCodes).length < 4;
  if (isJustACode && linkedTitles.length > 0) {
    const best = [...linkedTitles].sort((a, b) => a.length - b.length)[0];
    return best.replace(/\s*\((add-?on|copy)\)/gi, "").trim();
  }
  return bare;
}

function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface PullInState {
  backers: { total: number; claimed: number };
  items: PullInItem[];
  files: { id: string; name: string; displayName: string; size: string; isPdf: boolean; items: string[]; suggested: string[] }[];
  /** Files no Kickstarter item is matched to; the code does not unlock them. */
  unmatchedFileIds: string[];
  code: { id: string; code: string; name: string; isActive: boolean; redemptionCount: number } | null;
}

async function loadFiles(projectId: string): Promise<(PullInFile & { fileSize: number; mimeType: string | null; fileName: string })[]> {
  const files = await db.digitalFile.findMany({
    where: { projectId, uploadStatus: "READY", replacesFileId: null },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, fileName: true, fileSize: true, mimeType: true, rewardIds: true, addonIds: true },
  });
  const rules = await db.distributionRule.findMany({
    where: { projectId },
    select: { digitalFileId: true, triggerRewardId: true, triggerAddonId: true },
  });
  const rewardIds = new Set<string>();
  for (const f of files) [...f.rewardIds, ...f.addonIds].forEach((id: string) => rewardIds.add(id));
  for (const r of rules) [r.triggerRewardId, r.triggerAddonId].forEach((id) => id && rewardIds.add(id));
  const rewards = rewardIds.size
    ? await db.reward.findMany({ where: { id: { in: [...rewardIds] }, projectId }, select: { id: true, title: true } })
    : [];
  const titleById = new Map(rewards.map((r: { id: string; title: string }) => [r.id, r.title]));
  return files.map((f: { id: string; name: string; fileName: string; fileSize: number; mimeType: string | null; rewardIds: string[]; addonIds: string[] }) => {
    const ids = new Set<string>([...f.rewardIds, ...f.addonIds]);
    for (const r of rules) {
      if (r.digitalFileId !== f.id) continue;
      if (r.triggerRewardId) ids.add(r.triggerRewardId);
      if (r.triggerAddonId) ids.add(r.triggerAddonId);
    }
    return {
      id: f.id,
      name: f.name,
      fileName: f.fileName,
      fileSize: f.fileSize,
      mimeType: f.mimeType,
      linkedTitles: [...ids].map((id) => titleById.get(id)).filter((t): t is string => !!t),
    };
  });
}

async function loadItems(projectId: string): Promise<{ items: PullInItem[]; total: number; claimed: number }> {
  const rows = await db.externalBackerRecord.findMany({
    where: { projectId, source: PULL_IN_SOURCE },
    select: { items: true, claimedByUserId: true },
  });
  const byKey = new Map<string, PullInItem>();
  let claimed = 0;
  for (const r of rows) {
    if (r.claimedByUserId) claimed++;
    const list = Array.isArray(r.items) ? (r.items as unknown as BackerItem[]) : [];
    for (const it of list) {
      // The "reward" pseudo-item is one key per reward title, not one for all.
      const key = it.sku === "reward" ? `reward:${normalizeItemKey(it.label)}` : normalizeItemKey(it.sku);
      const prev = byKey.get(key);
      if (prev) prev.backers++;
      else byKey.set(key, { sku: it.sku, label: it.label, backers: 1 });
    }
  }
  return {
    items: [...byKey.values()].sort((a, b) => b.backers - a.backers || a.label.localeCompare(b.label)),
    total: rows.length,
    claimed,
  };
}

/** Everything the pull-in card shows: backers, items, files with their matching, and the code. */
export async function loadPullInState(projectId: string): Promise<PullInState> {
  const [files, { items, total, claimed }, code, project] = await Promise.all([
    loadFiles(projectId),
    loadItems(projectId),
    db.digitalAccessCode.findFirst({ where: { projectId, kind: PULL_IN_KIND }, orderBy: { createdAt: "asc" } }),
    db.project.findUnique({ where: { id: projectId }, select: { title: true } }),
  ]);
  const suggested = new Map(suggestFileRules(files, items, project?.title ?? "").map((r) => [r.fileId, r.items]));
  const saved = new Map(readFileRules(code?.fileRules).map((r) => [r.fileId, r.items]));
  const rows = files.map((f) => ({
    id: f.id,
    name: f.name,
    displayName: fileDisplayName(f.name, f.linkedTitles),
    size: sizeLabel(f.fileSize),
    isPdf: f.mimeType === "application/pdf" || /\.pdf$/i.test(f.fileName),
    // What is in force: the saved rule once a code exists, else the suggestion.
    items: code ? saved.get(f.id) ?? [] : suggested.get(f.id) ?? [],
    suggested: suggested.get(f.id) ?? [],
  }));
  return {
    backers: { total, claimed },
    items,
    files: rows,
    unmatchedFileIds: rows.filter((r) => r.items.length === 0).map((r) => r.id),
    code: code
      ? { id: code.id, code: code.code, name: code.name, isActive: code.isActive, redemptionCount: code.redemptionCount }
      : null,
  };
}

/**
 * Create the campaign's pull-in code, or bring it up to date. Called after
 * every import and whenever the creator edits the matching.
 *
 *  - `rules` given: saved as the matching (creator's edit).
 *  - `rules` omitted: existing rules are kept, and files that have none yet
 *    get the automatic suggestion, so a re-import never discards an edit.
 * Only files with at least one matched item are unlocked by the code.
 */
export async function syncPullInCode(params: {
  projectId: string;
  actorId: string;
  rules?: AccessCodeFileRule[];
  customCode?: string;
}): Promise<{ created: boolean; code: string } | { error: string }> {
  const { projectId, actorId } = params;
  const [files, { items, total }, existing, project] = await Promise.all([
    loadFiles(projectId),
    loadItems(projectId),
    db.digitalAccessCode.findFirst({ where: { projectId, kind: PULL_IN_KIND }, orderBy: { createdAt: "asc" } }),
    db.project.findUnique({ where: { id: projectId }, select: { slug: true, title: true } }),
  ]);
  if (!project) return { error: "Project not found" };
  if (total === 0) return { error: "Import your Kickstarter backer report first." };

  const fileIds = new Set(files.map((f) => f.id));
  let rules: AccessCodeFileRule[];
  if (params.rules) {
    rules = params.rules.filter((r) => fileIds.has(r.fileId) && r.items.length > 0);
  } else {
    const kept = new Map(readFileRules(existing?.fileRules).filter((r) => fileIds.has(r.fileId)).map((r) => [r.fileId, r.items]));
    for (const s of suggestFileRules(files, items, project.title)) if (!kept.has(s.fileId)) kept.set(s.fileId, s.items);
    rules = [...kept.entries()].map(([fileId, list]) => ({ fileId, items: list }));
  }
  const digitalFileIds = rules.map((r) => r.fileId);

  let wanted: string | null = null;
  if (params.customCode !== undefined && params.customCode.trim() !== "") {
    wanted = normalizeAccessCode(params.customCode);
    if (wanted.length < 6) return { error: "A custom code needs at least 6 letters or numbers." };
    const clash = await db.digitalAccessCode.findUnique({ where: { code: wanted }, select: { id: true } });
    if (clash && clash.id !== existing?.id) return { error: "That code is already in use. Pick another." };
  }

  if (existing) {
    await db.digitalAccessCode.update({
      where: { id: existing.id },
      data: {
        digitalFileIds,
        fileRules: rules as unknown as object[],
        requireBackerNumber: true,
        qualifyingItems: [],
        ...(wanted ? { code: wanted } : {}),
      },
    });
    log.info({ projectId, actorId, files: digitalFileIds.length }, "Pull-in code updated");
    return { created: false, code: wanted ?? existing.code };
  }

  let code = wanted ?? "";
  for (let attempt = 0; !code && attempt < 6; attempt++) {
    const candidate = generatePullInCode(project.slug);
    if (!(await db.digitalAccessCode.findUnique({ where: { code: candidate }, select: { id: true } }))) code = candidate;
  }
  if (!code) return { error: "Could not generate a unique code. Try again." };

  await db.digitalAccessCode.create({
    data: {
      projectId,
      name: "Kickstarter Discount Code",
      code,
      kind: PULL_IN_KIND,
      digitalFileIds,
      fileRules: rules as unknown as object[],
      requireBackerNumber: true,
      qualifyingItems: [],
      createdById: actorId,
    },
  });
  log.info({ projectId, actorId, files: digitalFileIds.length }, "Pull-in code created");
  return { created: true, code };
}
