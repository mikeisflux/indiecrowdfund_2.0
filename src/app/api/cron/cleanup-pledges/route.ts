import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const cronCleanupPledgesLogger = logger.child({ module: "cron-cleanup-pledges" });
import { db } from "@/lib/db";
import { clearAbandonedCarts } from "@/lib/pledges/abandoned-carts";
import { alertAdmins } from "@/lib/admin-alerts";

export const dynamic = "force-dynamic";

// Verify cron authorization
function verifyCronAuth(req: NextRequest): boolean {
  // Check for Vercel Cron secret (if using Vercel)
  const vercelCronSecret = process.env.CRON_SECRET;
  if (vercelCronSecret) {
    const authHeader = req.headers.get("authorization");
    if (authHeader === `Bearer ${vercelCronSecret}`) {
      return true;
    }
  }

  // Check for admin API key (for self-hosted cron)
  const adminApiKey = process.env.ADMIN_API_KEY;
  if (adminApiKey) {
    const authHeader = req.headers.get("authorization");
    if (authHeader === `Bearer ${adminApiKey}`) {
      return true;
    }
  }

  return false;
}

// POST - Run the stale pledge cleanup
export async function POST(req: NextRequest) {
  try {
    // Verify authorization
    if (!verifyCronAuth(req)) {
      cronCleanupPledgesLogger.info("[Cron] Unauthorized cleanup attempt");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let hoursOld = 48; // Default to 48 hours
    let dryRun = false;

    try {
      const body = await req.json();
      if (body.hoursOld) hoursOld = parseInt(body.hoursOld);
      if (body.dryRun !== undefined) dryRun = body.dryRun;
    } catch {
      // No body or invalid JSON, use defaults
    }

    cronCleanupPledgesLogger.info(`[Cron] Running stale pledge cleanup (hoursOld: ${hoursOld}, dryRun: ${dryRun})`);

    // Carts that opened a checkout with a processor (a Divinity Payments
    // hosted session, a Whop checkout) are not covered by the plain delete
    // below: they may have been paid with the callback lost. Those are
    // cleared only after the processor itself confirms nothing was paid.
    // See src/lib/pledges/abandoned-carts.ts.
    let checkedWithProcessor: Record<string, number | string>;
    try {
      const sweep = await clearAbandonedCarts({
        dryRun,
        minAgeMinutes: hoursOld * 60,
        source: "cron-cleanup-pledges",
      });
      checkedWithProcessor = {
        deleted: sweep.deleted,
        retired: sweep.retired,
        keptPaid: sweep.keptPaid,
        keptUnverified: sweep.keptUnverified,
        remaining: sweep.remaining,
      };
      if (sweep.needsAttention.length > 0) {
        await alertAdmins({
          title: `${sweep.needsAttention.length} unfinished checkout${sweep.needsAttention.length === 1 ? "" : "s"} look paid`,
          message:
            "These carts were never recorded as pledges, but the processor holds a payment or a saved card for them. They were left alone:\n" +
            sweep.needsAttention
              .slice(0, 20)
              .map((a) => `${a.pledgeId} · $${a.amount.toFixed(2)} · ${a.processor}: ${a.reason}`)
              .join("\n"),
          actionUrl: "/admin/settings",
          throttleKey: "abandoned-carts-look-paid",
          throttleMinutes: 24 * 60,
        }).catch(() => {});
      }
    } catch (err) {
      cronCleanupPledgesLogger.error({ err: formatError(err) }, "[Cron] Processor-checked cart sweep failed");
      checkedWithProcessor = { error: "sweep failed" };
    }

    // Calculate the cutoff time
    const cutoffTime = new Date(Date.now() - hoursOld * 60 * 60 * 1000);

    // Find stale PENDING pledges - includes Stripe, DivinityCoin, and PayPal
    // A pledge is stale if:
    // 1. Status is PENDING
    // 2. Created more than N hours ago
    // 3. For Stripe: No payment method saved AND no confirmation sent AND no failure reason
    // 4. For DivinityCoin: No payment ID (never completed payment)
    // 5. For PayPal: No order ID captured (never completed payment; PayPal orders auto-expire ~3h)
    //
    // NOTE: House convention: `NOT: { field: null }` rather than `{ field: { not: null } }` on nullable // fields at runtime — use `NOT: { field: null }` wrapper syntax instead.
    const staleWhere = {
      status: "PENDING" as const,
      deletedAt: null,
      createdAt: { lt: cutoffTime },
      OR: [
        // Stripe pledges: no payment method, no confirmation, no failure
        {
          paymentProcessor: "STRIPE" as const,
          stripePaymentMethodId: null,
          confirmationEmailSent: false,
          lastFailureReason: null,
        },
        // DivinityCoin pledges: never paid (no payment ID) AND no card on
        // file. Both halves matter.
        //
        // "PENDING with no payment ID" is not abandonment for DivinityCoin —
        // it is also what every healthy deferred-capture pledge looks like for
        // the whole life of its campaign, and what a pledge mid-retry looks
        // like while the funded-campaigns cron works its backoff ladder (1h,
        // 6h, 24h, 72h, 168h — eleven days, far past this 48h cutoff). Without
        // the card-on-file guard this sweep deletes live pledges, and it
        // deletes rather than cancels, taking their PledgeAddon rows with them.
        //
        // A saved payment method is the signal that the backer finished
        // checkout and is waiting on us, so it is the line between "abandoned
        // cart" and "money we are going to collect". The STRIPE branch above
        // has always drawn it that way; this branch was missing it.
        //
        // And a pledge that opened a hosted checkout session is never
        // abandoned from our side of the fence: the backer may have paid and
        // the return to our page dropped. One such pledge was hard-deleted
        // here after 48h with $55 captured at DC, and with the row gone the
        // reconcile sweeper had nothing to recover. Session pledges belong to
        // reconcile-dc-pledges, which asks DC whether they were paid.
        {
          paymentProcessor: "DIVINITYCOIN" as const,
          divinityCoinPaymentId: null,
          divinityCoinPaymentMethodId: null,
          divinityCoinCheckoutSessionId: null,
          confirmationEmailSent: false,
        },
        // PayPal pledges: never authorized, so nothing was ever owed.
        //
        // These were two branches — one for `paypalOrderId` set, one for it
        // null — which between them matched every PENDING PayPal pledge and
        // made the column irrelevant. That swept up authorized pledges, and
        // an authorized PayPal pledge is money a backer has committed and a
        // creator is owed: captureAuthorizedPaypalPledges selects exactly
        // PAYPAL + PENDING + paypalAuthorizationId, and captures them when
        // the campaign hits its goal. Deleting one stranded a real payment
        // and took the audit trail with it.
        //
        // PayPal is withdrawn as a way to pay in, but pledges authorized
        // before the withdrawal still have to settle. An authorization is
        // never garbage to collect — not even an expired one, which is the
        // record of a debt that went uncollected and needs to stay visible.
        //
        // Genuine abandonment is a checkout that never reached an
        // authorization at all, which is what this now matches.
        {
          paymentProcessor: "PAYPAL" as const,
          paypalAuthorizationId: null,
          confirmationEmailSent: false,
        },
      ],
    };

    const stalePledges = await db.pledge.findMany({
      where: staleWhere,
      select: {
        id: true,
        amount: true,
        createdAt: true,
        paymentProcessor: true,
        paypalOrderId: true,
        project: {
          select: { title: true },
        },
        user: {
          select: { email: true },
        },
      },
    });

    if (dryRun) {
      cronCleanupPledgesLogger.info(`[Cron] Dry run: Would cleanup ${stalePledges.length} stale pledges`);
      return NextResponse.json({
        success: true,
        dryRun: true,
        count: stalePledges.length,
        // Says DELETE because that is what the live path does — deleteMany,
        // plus the pledges' PledgeAddon rows. This used to read "mark as
        // CANCELLED", which describes a reversible status change and would
        // reasonably lead someone to approve a dry run they would not have
        // approved had it said the rows were going away for good.
        message: `Would permanently DELETE ${stalePledges.length} stale pledges (and their add-on rows)`,
        checkedWithProcessor,
      });
    }

    if (stalePledges.length === 0) {
      cronCleanupPledgesLogger.info("[Cron] No stale pledges found to cleanup");
      return NextResponse.json({
        success: true,
        count: 0,
        message: "No stale pledges to cleanup",
        checkedWithProcessor,
      });
    }

    // Delete stale pledges (not just mark as cancelled)
    const pledgeIds = stalePledges.map((p) => p.id);

    // Log details for auditing before deletion
    stalePledges.forEach((p) => {
      cronCleanupPledgesLogger.info(`[Cron] Deleting stale pledge ${p.id} ($${p.amount}) for "${p.project.title}" - user: ${p.user.email}`);
    });

    // Delete associated addons first (foreign key constraint)
    await db.pledgeAddon.deleteMany({
      where: { pledgeId: { in: pledgeIds } },
    });

    // Delete the pledges — re-apply the stale filter in the WHERE so a
    // pledge that completed checkout between the findMany and here (e.g.
    // user finally returned and set a payment method seconds before cron
    // ran) is NOT wrongly deleted. With `id IN (...)` + the filter, only
    // pledges still matching the stale criteria get removed.
    const deleted = await db.pledge.deleteMany({
      where: {
        ...staleWhere,
        id: { in: pledgeIds },
      },
    });

    cronCleanupPledgesLogger.info(`[Cron] Deleted ${deleted.count} stale pledges`);

    return NextResponse.json({
      success: true,
      count: deleted.count,
      message: `Deleted ${deleted.count} stale pledges`,
      totalAmountCleared: stalePledges.reduce((sum, p) => sum + Number(p.amount), 0),
      checkedWithProcessor,
    });
  } catch (error) {
    cronCleanupPledgesLogger.error({ err: formatError(error) }, "[Cron] Error in pledge cleanup:");
    return NextResponse.json(
      { error: "Failed to cleanup stale pledges" },
      { status: 500 }
    );
  }
}

// GET - Health check / status
export async function GET(req: NextRequest) {
  if (!verifyCronAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Get current count of stale pledges (Stripe, DivinityCoin, and PayPal)
  const cutoffTime = new Date(Date.now() - 48 * 60 * 60 * 1000);

  const staleCount = await db.pledge.count({
    where: {
      status: "PENDING",
      createdAt: { lt: cutoffTime },
      OR: [
        {
          paymentProcessor: "STRIPE",
          stripePaymentMethodId: null,
          confirmationEmailSent: false,
          lastFailureReason: null,
        },
        {
          paymentProcessor: "DIVINITYCOIN",
          divinityCoinPaymentId: null,
        },
        {
          paymentProcessor: "PAYPAL",
          NOT: { paypalOrderId: null },
        },
        {
          paymentProcessor: "PAYPAL",
          paypalOrderId: null,
        },
      ],
    },
  });

  return NextResponse.json({
    status: "ok",
    stalePledgesCount: staleCount,
    nextCleanupThreshold: "48 hours",
  });
}
