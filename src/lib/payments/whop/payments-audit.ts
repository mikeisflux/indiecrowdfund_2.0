import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { alertAdmins } from "@/lib/admin-alerts";
import { getWhopConfig, getWhopClient } from "./config";
import { classifyWhopPayment, type WhopPaymentRow } from "./paid-carts";
import { readWhopPayments } from "./refunds";

const log = logger.child({ module: "whop-payments-audit" });

/**
 * The other direction of the cart sweep.
 *
 * `settleWhopCarts` starts from the site's carts and asks Whop about each.
 * That cannot see money Whop took for something the site has no cart for:
 * a cart that was deleted, an add-on payment whose browser never came back,
 * a refund made in the Whop dashboard while the webhook was down. This
 * starts from Whop's payments and asks the site about each.
 *
 * It only reports. Nothing here moves money or changes a pledge.
 */

export type WhopAuditKind =
  /** Whop was paid; the site has no order for it. */
  | "no_order"
  /** Whop was paid; the cart is still unfinished and the sweep has not recorded it. */
  | "not_recorded"
  /** A second payment against an order that is already paid by another. */
  | "extra_payment"
  /** An add-on, upgrade or balance payment that was never applied to the order. */
  | "addon_not_applied"
  /** Whop refunded the order's payment in full; the site still shows it paid. */
  | "refund_not_recorded";

export interface WhopAuditFinding {
  kind: WhopAuditKind;
  paymentId: string;
  amount: number;
  paidAt: string | null;
  pledgeId: string | null;
  backerEmail: string | null;
  projectTitle: string | null;
}

export interface AuditPaymentRow extends WhopPaymentRow {
  created_at?: string | null;
  paid_at?: string | null;
}

export interface AuditPledge {
  id: string;
  status: string;
  counted: boolean;
  whopPaymentId: string | null;
  deleted: boolean;
  metadata: unknown;
  backerEmail: string | null;
  projectTitle: string | null;
}

function duplicatePaymentId(metadata: unknown): string | null {
  const meta = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>) : {};
  const dup = meta.duplicatePayment;
  if (!dup || typeof dup !== "object") return null;
  const id = (dup as Record<string, unknown>).paymentId;
  return typeof id === "string" ? id : null;
}

/** Compare Whop's payments with the site's pledges. Pure, so it can be tested. */
export function findUnmatchedWhopPayments(rows: AuditPaymentRow[], pledges: Map<string, AuditPledge>): WhopAuditFinding[] {
  const findings: WhopAuditFinding[] = [];
  for (const row of rows) {
    if (!row.id) continue;
    const state = classifyWhopPayment(row);
    if (state !== "paid" && state !== "refunded") continue;

    const type = typeof row.metadata?.type === "string" ? row.metadata.type : null;
    const pledgeId = typeof row.metadata?.pledgeId === "string" ? row.metadata.pledgeId : null;
    const pledge = pledgeId ? pledges.get(pledgeId) : undefined;
    const finding = (kind: WhopAuditKind): WhopAuditFinding => ({
      kind,
      paymentId: row.id as string,
      amount: Number(row.total ?? row.usd_total ?? 0),
      paidAt: row.paid_at ?? row.created_at ?? null,
      pledgeId,
      backerEmail: pledge?.backerEmail ?? null,
      projectTitle: pledge?.projectTitle ?? null,
    });

    if (state === "refunded") {
      // Only the order's own checkout payment refunds the order.
      if (!type && pledge && !pledge.deleted && pledge.status === "COMPLETED" && pledge.counted && pledge.whopPaymentId === row.id) {
        findings.push(finding("refund_not_recorded"));
      }
      continue;
    }

    if (!pledge || pledge.deleted) {
      findings.push(finding("no_order"));
      continue;
    }

    if (type === "upcharge") {
      if (!readWhopPayments(pledge.metadata).some((p) => p.id === row.id)) findings.push(finding("addon_not_applied"));
      continue;
    }

    if (type === "pledge_charge") {
      // The saved-card charge. The charge job settles one it has not heard
      // about; only a second charge on a finished pledge is a finding.
      if (pledge.status === "COMPLETED" && pledge.whopPaymentId && pledge.whopPaymentId !== row.id) findings.push(finding("extra_payment"));
      continue;
    }

    if (pledge.counted) {
      if (pledge.whopPaymentId && pledge.whopPaymentId !== row.id) findings.push(finding("extra_payment"));
      continue;
    }
    // An unfinished cart. One the sweep already flagged as a second charge
    // has its own alert; anything else should have been recorded.
    if (duplicatePaymentId(pledge.metadata) === row.id) continue;
    findings.push(finding("not_recorded"));
  }
  return findings;
}

export interface WhopAuditResult {
  whopUnreachable: boolean;
  lookbackDays: number;
  paymentsSeen: number;
  paid: number;
  refunded: number;
  findings: WhopAuditFinding[];
}

async function loadRows(since: Date, maxRows: number): Promise<AuditPaymentRow[] | null> {
  try {
    const config = await getWhopConfig();
    const client = await getWhopClient();
    const rows: AuditPaymentRow[] = [];
    for await (const row of client.payments.list({
      company_id: config.companyId,
      created_after: since.toISOString(),
      first: 100,
    })) {
      if (rows.length >= maxRows) return null;
      rows.push(row as unknown as AuditPaymentRow);
    }
    return rows;
  } catch (err) {
    log.error({ err: String(err) }, "Could not read Whop payments for the audit");
    return null;
  }
}

export async function auditWhopPayments(lookbackDays: number): Promise<WhopAuditResult> {
  const result: WhopAuditResult = { whopUnreachable: false, lookbackDays, paymentsSeen: 0, paid: 0, refunded: 0, findings: [] };
  const rows = await loadRows(new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000), 5000);
  if (!rows) {
    result.whopUnreachable = true;
    return result;
  }
  result.paymentsSeen = rows.length;
  for (const row of rows) {
    const state = classifyWhopPayment(row);
    if (state === "paid") result.paid++;
    else if (state === "refunded") result.refunded++;
  }

  const ids = [...new Set(rows.map((r) => r.metadata?.pledgeId).filter((id): id is string => typeof id === "string"))];
  const pledges = new Map<string, AuditPledge>();
  for (let i = 0; i < ids.length; i += 500) {
    // Deleted rows included: a payment for a deleted cart is the finding.
    const found = await db.pledge.findMany({
      where: { id: { in: ids.slice(i, i + 500) } },
      select: {
        id: true,
        status: true,
        confirmationEmailSent: true,
        whopPaymentId: true,
        deletedAt: true,
        metadata: true,
        user: { select: { email: true } },
        project: { select: { title: true } },
      },
    });
    for (const p of found) {
      pledges.set(p.id, {
        id: p.id,
        status: p.status,
        counted: p.confirmationEmailSent,
        whopPaymentId: p.whopPaymentId,
        deleted: p.deletedAt !== null,
        metadata: p.metadata,
        backerEmail: p.user?.email ?? null,
        projectTitle: p.project?.title ?? null,
      });
    }
  }

  result.findings = findUnmatchedWhopPayments(rows, pledges);
  return result;
}

const KIND_TEXT: Record<WhopAuditKind, string> = {
  no_order: "Paid at Whop, no order on the site",
  not_recorded: "Paid at Whop, cart still unfinished",
  extra_payment: "Second payment on an order that is already paid",
  addon_not_applied: "Add-on or balance payment never applied to the order",
  refund_not_recorded: "Refunded at Whop, still shown as paid",
};

let lastRunAt = 0;
const RUN_EVERY_MS = 60 * 60 * 1000;

/** The lookback the scheduled audit uses; the admin button looks back further. */
export const WHOP_AUDIT_LOOKBACK_DAYS = 3;

/**
 * Run the audit, log what it saw and alert admins to anything unmatched.
 * From the five-minute job it runs once an hour per server process (and
 * right after a deploy); `force` runs it now.
 */
export async function runWhopPaymentsAudit(
  source: string,
  lookbackDays: number = WHOP_AUDIT_LOOKBACK_DAYS,
  opts: { force?: boolean } = {}
): Promise<WhopAuditResult | null> {
  if (!opts.force && Date.now() - lastRunAt < RUN_EVERY_MS) return null;
  lastRunAt = Date.now();

  const result = await auditWhopPayments(lookbackDays);
  if (result.whopUnreachable) {
    // Try again at the next run instead of waiting out the hour.
    lastRunAt = 0;
    return result;
  }

  log.info(
    {
      source,
      lookbackDays,
      paymentsSeen: result.paymentsSeen,
      paid: result.paid,
      refunded: result.refunded,
      unmatched: result.findings.length,
      findings: result.findings.map((f) => ({ kind: f.kind, paymentId: f.paymentId, amount: f.amount, pledgeId: f.pledgeId })),
    },
    "Whop payments audit"
  );

  if (result.findings.length > 0) {
    await alertAdmins({
      // A fixed title: the alert is throttled by it.
      title: "Whop payments that do not match an order",
      message:
        "Whop holds these payments and the site's orders do not account for them. Open each in Whop (Payments) and either refund it or contact the backer. Nothing was changed automatically.\n" +
        result.findings
          .slice(0, 30)
          .map(
            (f) =>
              `${KIND_TEXT[f.kind]} · $${f.amount.toFixed(2)} · Whop payment ${f.paymentId}` +
              (f.backerEmail ? ` · ${f.backerEmail}` : "") +
              (f.projectTitle ? ` · ${f.projectTitle}` : "") +
              (f.pledgeId ? ` · pledge ${f.pledgeId}` : "")
          )
          .join("\n"),
      actionUrl: "/admin/settings",
      email: true,
      throttleKey: "whop-payments-audit",
      throttleMinutes: 12 * 60,
    }).catch(() => {});
  }
  return result;
}
