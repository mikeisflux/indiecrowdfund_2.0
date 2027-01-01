import { NextRequest, NextResponse } from "next/server";
import Whop from "@whop/sdk";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { auditLog } from "@/lib/audit";
import { getWhopConfig } from "@/lib/payments/whop";
import { invalidateWhopRoutingCache, WHOP_SUPPORTS_SAVED_CARD } from "@/lib/payments/processor-policy";

const log = logger.child({ module: "admin-payment-routing" });

export const dynamic = "force-dynamic";

/**
 * The platform switch that sends every new payment on a Divinity Payments
 * campaign through Whop (see src/lib/payments/processor-policy.ts).
 *
 *   GET                       current state and what it affects
 *   POST { action: "test" }   check the Whop connection, change nothing
 *   POST { action: "enable" } test Whop, then turn the switch on
 *   POST { action: "disable" } turn the switch off
 *
 * Turning it on never moves money that was already taken: existing
 * Divinity Payments pledges keep their own refund, dispute and payout
 * paths.
 */

async function requireSuperAdmin() {
  const session = await auth();
  if (!session?.user?.id || session.user.role !== "SUPER_ADMIN") return null;
  return session.user;
}

/**
 * Prove the Whop connection can open a checkout: the same API call a real
 * pledge makes, for $1. It creates a checkout configuration only. Nobody
 * is charged.
 */
async function testWhop(): Promise<{ ok: true; checkoutId: string; webhookSecretSet: boolean } | { ok: false; error: string }> {
  try {
    const config = await getWhopConfig();
    const client = new Whop({ apiKey: config.apiKey });
    const checkout = await client.checkoutConfigurations.create({
      plan: {
        company_id: config.companyId,
        currency: "usd",
        initial_price: 1,
        plan_type: "one_time",
        release_method: "buy_now",
      },
      metadata: { type: "routing-preflight" },
    });
    if (!checkout?.id) return { ok: false, error: "Whop answered without a checkout id." };
    return { ok: true, checkoutId: checkout.id, webhookSecretSet: !!config.webhookSecret };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ err: message }, "Whop routing preflight failed");
    return { ok: false, error: message };
  }
}

async function affected() {
  const campaigns = await db.project.groupBy({
    by: ["status", "campaignType"],
    where: { deletedAt: null, paymentProcessor: "DIVINITYCOIN", status: { in: ["DRAFT", "SUBMITTED", "APPROVED", "LIVE", "FUNDED"] } },
    _count: { _all: true },
  });
  const count = (statuses: string[], type?: string) =>
    campaigns
      .filter((c: { status: string; campaignType: string }) => statuses.includes(c.status) && (!type || c.campaignType === type))
      .reduce((sum: number, c: { _count: { _all: number } }) => sum + c._count._all, 0);
  return {
    live: count(["LIVE"]),
    funded: count(["FUNDED"]),
    notLaunched: count(["DRAFT", "SUBMITTED", "APPROVED"]),
    allOrNothingNotLaunched: count(["DRAFT", "SUBMITTED", "APPROVED"], "ALL_OR_NOTHING"),
  };
}

export async function GET() {
  try {
    const user = await requireSuperAdmin();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const [settings, counts] = await Promise.all([
      db.platformSettings.findUnique({
        where: { id: "default" },
        select: { routeNewPaymentsToWhop: true, routeNewPaymentsToWhopAt: true, whopEnabled: true, whopEnvironment: true },
      }),
      affected(),
    ]);

    return NextResponse.json({
      on: !!settings?.routeNewPaymentsToWhop,
      since: settings?.routeNewPaymentsToWhopAt ?? null,
      whopEnabled: !!settings?.whopEnabled,
      whopEnvironment: settings?.whopEnvironment ?? "production",
      whopSavesCards: WHOP_SUPPORTS_SAVED_CARD,
      counts,
    });
  } catch (error) {
    log.error({ err: String(error) }, "payment routing GET failed");
    return NextResponse.json({ error: "Failed to load payment routing" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireSuperAdmin();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const action = typeof body?.action === "string" ? body.action : "";

    if (action === "test") {
      const result = await testWhop();
      return NextResponse.json(result, { status: result.ok ? 200 : 502 });
    }

    if (action === "enable") {
      const settings = await db.platformSettings.findUnique({
        where: { id: "default" },
        select: { whopEnvironment: true, routeNewPaymentsToWhop: true },
      });
      if (settings?.whopEnvironment === "sandbox") {
        return NextResponse.json(
          { error: "Whop is set to sandbox. Switch it to production in the Whop settings below before routing real payments to it." },
          { status: 400 }
        );
      }
      // Never switch checkout onto a connection that cannot open a checkout.
      const test = await testWhop();
      if (!test.ok) {
        return NextResponse.json(
          { error: `Whop did not accept a test checkout, so nothing was changed. Whop said: ${test.error}` },
          { status: 502 }
        );
      }
      await db.platformSettings.update({
        where: { id: "default" },
        data: { routeNewPaymentsToWhop: true, routeNewPaymentsToWhopAt: new Date(), whopEnabled: true },
      });
      invalidateWhopRoutingCache();
      auditLog({
        action: "SETTINGS_CHANGE",
        actorId: user.id,
        actorEmail: user.email ?? undefined,
        targetType: "SETTINGS",
        details: { setting: "routeNewPaymentsToWhop", from: !!settings?.routeNewPaymentsToWhop, to: true, preflightCheckoutId: test.checkoutId },
      });
      log.warn({ actorId: user.id }, "Payment routing ON: new Divinity Payments campaign payments now go to Whop");
      return NextResponse.json({ ok: true, on: true, webhookSecretSet: test.webhookSecretSet });
    }

    if (action === "disable") {
      await db.platformSettings.update({
        where: { id: "default" },
        data: { routeNewPaymentsToWhop: false },
      });
      invalidateWhopRoutingCache();
      auditLog({
        action: "SETTINGS_CHANGE",
        actorId: user.id,
        actorEmail: user.email ?? undefined,
        targetType: "SETTINGS",
        details: { setting: "routeNewPaymentsToWhop", to: false },
      });
      log.warn({ actorId: user.id }, "Payment routing OFF: campaigns use their own processor again");
      return NextResponse.json({ ok: true, on: false });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    log.error({ err: String(error) }, "payment routing POST failed");
    return NextResponse.json({ error: "Failed to update payment routing" }, { status: 500 });
  }
}
