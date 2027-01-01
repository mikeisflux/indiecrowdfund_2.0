import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const adminPayoutsWhopLogger = logger.child({ module: "admin-payouts-whop" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { loadProjectRailTotals, emptyProjectRails, projectIdsWithWhopMoney, ensureWhopBankAccount } from "@/lib/payouts/processor-split";
import { loadChargebackCards } from "@/lib/payouts/chargeback-card-summary";
import { loadRecoveredCredits, loadCreatorFundedRefunds } from "@/lib/payouts/project-balance";
import { computeWhopPayoutMath } from "@/lib/payouts/whop-balance";

export const dynamic = "force-dynamic";

async function requireAdmin() {
  const session = await auth();
  if (!session?.user?.id) return { error: "Unauthorized", status: 401 };
  const user = await db.user.findFirst({
    where: { id: session.user.id, deletedAt: null },
    select: { role: true },
  });
  if (user?.role !== "SUPER_ADMIN") return { error: "Forbidden - Super Admin access required", status: 403 };
  return { user: session.user };
}

// GET - Fetch Whop projects that need payouts
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAdmin();
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status");

    const now = new Date();
    // Whop campaigns, plus campaigns on another processor that took money
    // through Whop once new payments were routed there.
    const routedProjectIds = await projectIdsWithWhopMoney();
    const where: Record<string, unknown> = {
      deletedAt: null,
      AND: [{ OR: [{ paymentProcessor: "WHOP" }, { id: { in: routedProjectIds } }] }],
      OR: [
        { status: { in: ["FUNDED", "FAILED"] } },
        { status: "LIVE", fundedAt: { not: null }, endDate: { lt: now } },
      ],
    };

    if (search) {
      (where.AND as unknown[]).push({
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { creator: { name: { contains: search, mode: "insensitive" } } },
          { creator: { email: { contains: search, mode: "insensitive" } } },
        ],
      });
    }

    const projects = await db.project.findMany({
      where,
      include: {
        grantAgreement: {
          select: { version: true, acceptedAt: true, taxLegalName: true, taxEntityType: true, taxIdLast4: true },
        },
        creator: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            whopBankAccount: {
              select: {
                id: true,
                bankNameDisplay: true,
                accountLastFour: true,
                accountType: true,
                isVerified: true,
                verifiedAt: true,
                bankCountry: true,
              },
            },
            // Fallback for a creator who only ever saved bank details for
            // Divinity Payments: those are copied to the Whop payout
            // account when the first Whop settlement is created.
            divinityCoinBankAccount: {
              select: {
                id: true,
                bankNameDisplay: true,
                accountLastFour: true,
                accountType: true,
                isVerified: true,
                verifiedAt: true,
                bankCountry: true,
              },
            },
          },
        },
        pledges: {
          where: { status: "COMPLETED", deletedAt: null },
          select: { id: true, amount: true },
        },
        whopSettlements: {
          select: {
            id: true,
            amount: true,
            status: true,
            processedAt: true,
            completedAt: true,
          },
        },
      },
      orderBy: { fundedAt: "desc" },
    });

    const projectIds = projects.map((p) => p.id);

    // Chargeback protection cards (project-level with account-level
    // fallback) — the recoup target the dialog shows next to the money.
    const chargebackCards = await loadChargebackCards(
      projectIds,
      [...new Set(projects.map((p) => p.creator.id))]
    );

    // Money the creator already paid back from their card: charged
    // chargeback recoups and refunds they funded after the campaign closed.
    // Credited into the balance so neither reads as "owes back".
    const [recoveredCredits, fundedRefunds] = await Promise.all([
      loadRecoveredCredits(projectIds),
      loadCreatorFundedRefunds(projectIds),
    ]);

    // Fetch refund data for all projects in batch
    const refundedPledges = await db.pledge.findMany({
      where: { projectId: { in: projectIds }, status: "REFUNDED", deletedAt: null },
      select: {
        id: true, projectId: true, amount: true, lastFailureReason: true, updatedAt: true,
        user: { select: { name: true, email: true } },
      },
    });

    const refundActivities = await db.fulfillmentActivity.findMany({
      where: { projectId: { in: projectIds }, type: "REFUND_ISSUED" },
      select: {
        id: true, projectId: true, description: true, metadata: true, createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    // Group refund data by project
    const refundsByProject = new Map<string, {
      fullRefundTotal: number; fullRefundCount: number;
      partialRefundTotal: number; partialRefundCount: number;
      totalRefunded: number;
      refunds: Array<{ id: string; type: "full" | "partial"; amount: number; backerName: string | null; backerEmail: string; reason: string | null; date: string }>;
    }>();

    for (const projectId of projectIds) {
      const projectRefundedPledges = refundedPledges.filter((p) => p.projectId === projectId);
      const projectRefundActivities = refundActivities.filter((a: { projectId: string }) => a.projectId === projectId);
      let fullRefundTotal = 0;
      let partialRefundTotal = 0;
      const refunds: Array<{ id: string; type: "full" | "partial"; amount: number; backerName: string | null; backerEmail: string; reason: string | null; date: string }> = [];

      for (const pledge of projectRefundedPledges) {
        const amount = Number(pledge.amount);
        fullRefundTotal += amount;
        refunds.push({ id: pledge.id, type: "full", amount, backerName: pledge.user.name, backerEmail: pledge.user.email, reason: pledge.lastFailureReason, date: pledge.updatedAt.toISOString() });
      }

      for (const activity of projectRefundActivities) {
        const meta = activity.metadata as Record<string, unknown> | null;
        if (meta?.isPartialRefund) {
          const amount = Number(meta.refundAmount || 0);
          if (amount > 0) {
            partialRefundTotal += amount;
            refunds.push({ id: activity.id, type: "partial", amount, backerName: null, backerEmail: "", reason: activity.description || null, date: activity.createdAt.toISOString() });
          }
        }
      }

      refunds.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

      refundsByProject.set(projectId, {
        fullRefundTotal,
        fullRefundCount: projectRefundedPledges.length,
        partialRefundTotal,
        partialRefundCount: refunds.filter((r) => r.type === "partial").length,
        totalRefunded: fullRefundTotal + partialRefundTotal,
        refunds,
      });
    }

    const whopPayoutPlatformSettings = await db.platformSettings.findUnique({ where: { id: "default" }, select: { platformFee: true } });
    const whopPlatformFeeRate = whopPayoutPlatformSettings?.platformFee ? Number(whopPayoutPlatformSettings.platformFee) / 100 : 0.03;

    const railTotals = await loadProjectRailTotals(projectIds);

    const formattedProjects = projects.map((project) => {
      // Only the money Whop holds. On a campaign set to another processor
      // that is the pledges and add-ons paid after payments were routed here.
      const rails = railTotals.get(project.id) ?? emptyProjectRails();
      const totalRaised = rails.whop.raised;
      const projectRefunds = refundsByProject.get(project.id) || {
        fullRefundTotal: 0, fullRefundCount: 0, partialRefundTotal: 0, partialRefundCount: 0, totalRefunded: 0, refunds: [],
      };

      const settlements = project.whopSettlements || [];
      const completedSettlements = settlements.filter((s: { status: string }) => s.status === "COMPLETED");
      const amountSettled = completedSettlements.reduce((sum: number, s: { amount: unknown }) => sum + Number(s.amount), 0);
      const pendingSettlements = settlements.filter((s: { status: string }) => ["PENDING", "PROCESSING", "INITIATED"].includes(s.status));
      const hasPendingSettlement = pendingSettlements.length > 0;

      // Shared Whop payout math (see whop-balance.ts), so the figure here
      // and the credit a creator-funded refund records agree to the cent.
      // Whop's per-transaction fee is charged on every card payment, so
      // an add-on payment counts as well as a checkout.
      const backerCount = rails.whop.transactions;
      const bankAccount = project.creator.whopBankAccount ?? project.creator.divinityCoinBankAccount;
      const math = computeWhopPayoutMath({
        totalRaised,
        partialRefundTotal: rails.whop.partialRefunds,
        backerCount,
        bankCountry: bankAccount?.bankCountry,
        platformFeeRate: whopPlatformFeeRate,
        amountSettled,
        recoveredCredit: recoveredCredits.get(project.id)?.charged || 0,
        writtenOffCredit: recoveredCredits.get(project.id)?.writtenOff || 0,
      });
      const { effectiveRevenue, processorFee, perTransactionFee, partnerFee, platformFee, totalFees, amountOwed, remainingAmount } = math;
      const intlFees = {
        bankCountry: math.bankCountry,
        isInternational: math.isInternational,
        wireFee: math.wireFee,
        currencyConversionFee: math.currencyConversionFee,
      };

      return {
        id: project.id,
        title: project.title,
        grantAgreement: project.grantAgreement
          ? {
              signed: true,
              version: project.grantAgreement.version,
              acceptedAt: project.grantAgreement.acceptedAt,
              taxLegalName: project.grantAgreement.taxLegalName,
              taxEntityType: project.grantAgreement.taxEntityType,
              taxIdLast4: project.grantAgreement.taxIdLast4,
            }
          : { signed: false },
        slug: project.slug,
        imageUrl: project.imageUrl,
        status: project.status,
        paymentProcessor: "WHOP",
        // The campaign's own setting. When it is not WHOP this row is only
        // the part of the campaign that was collected through Whop.
        campaignProcessor: project.paymentProcessor,
        collectedElsewhere: rails.other.raised,
        bankDetailsFromDivinityPayments: !project.creator.whopBankAccount && !!project.creator.divinityCoinBankAccount,
        fundedAt: project.fundedAt,
        totalRaised,
        effectiveRevenue,
        processorFee,
        perTransactionFee,
        partnerFee,
        platformFee,
        bankCountry: intlFees.bankCountry,
        isInternational: intlFees.isInternational,
        wireFee: intlFees.wireFee,
        currencyConversionFee: intlFees.currencyConversionFee,
        totalFees,
        amountOwed,
        amountSettled,
        recoveredCredit: math.recoveredCredit,
        remainingAmount,
        backerCount,
        hasBank: !!bankAccount,
        bankVerified: bankAccount?.isVerified || false,
        hasPendingSettlement,
        totalRefunded: projectRefunds.totalRefunded,
        fullRefundTotal: projectRefunds.fullRefundTotal,
        fullRefundCount: projectRefunds.fullRefundCount,
        partialRefundTotal: projectRefunds.partialRefundTotal,
        partialRefundCount: projectRefunds.partialRefundCount,
        refunds: projectRefunds.refunds,
        creatorFundedRefunds: fundedRefunds.get(project.id) ?? [],
        settlementStatus: hasPendingSettlement
          ? "processing"
          : remainingAmount < 0
          ? "overpaid"
          : remainingAmount <= 0
          ? "settled"
          : "pending",
        creator: {
          id: project.creator.id,
          name: project.creator.name,
          email: project.creator.email,
          image: project.creator.image,
          bankAccount: bankAccount
            ? { id: bankAccount.id, bankName: bankAccount.bankNameDisplay, accountLastFour: bankAccount.accountLastFour, accountType: bankAccount.accountType, isVerified: bankAccount.isVerified }
            : null,
        },
        chargebackCard: chargebackCards.forProject(project.id, project.creator.id),
        settlements: settlements.map((s: { id: string; amount: unknown; status: string; processedAt: Date | null; completedAt: Date | null }) => ({
          id: s.id,
          amount: Number(s.amount),
          status: s.status,
          processedAt: s.processedAt,
          completedAt: s.completedAt,
        })),
      };
    });

    let filteredProjects = formattedProjects;
    if (status === "pending") filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "pending");
    else if (status === "settled") filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "settled");
    else if (status === "processing") filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "processing");
    else if (status === "overpaid") filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "overpaid");

    const totalRefundedAll = filteredProjects.reduce((sum, p) => sum + p.totalRefunded, 0);
    const overpaidProjects = filteredProjects.filter((p) => p.settlementStatus === "overpaid");

    const stats = {
      totalProjects: filteredProjects.length,
      pendingPayouts: filteredProjects.filter((p) => p.settlementStatus === "pending").length,
      processingPayouts: filteredProjects.filter((p) => p.settlementStatus === "processing").length,
      settledPayouts: filteredProjects.filter((p) => p.settlementStatus === "settled").length,
      overpaidPayouts: overpaidProjects.length,
      totalAmountOwed: filteredProjects.reduce((sum, p) => sum + p.amountOwed, 0),
      totalAmountSettled: filteredProjects.reduce((sum, p) => sum + p.amountSettled, 0),
      totalRemaining: filteredProjects.reduce((sum, p) => sum + p.remainingAmount, 0),
      totalRefunded: totalRefundedAll,
      totalOverpaid: Math.abs(overpaidProjects.reduce((sum, p) => sum + p.remainingAmount, 0)),
      projectsWithoutBank: filteredProjects.filter((p) => !p.hasBank).length,
    };

    return NextResponse.json({ projects: filteredProjects, stats });
  } catch (error) {
    adminPayoutsWhopLogger.error({ err: formatError(error) }, "Error fetching Whop payouts:");
    return NextResponse.json({ error: "Failed to fetch Whop payouts" }, { status: 500 });
  }
}

// POST - Create a Whop settlement record
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin();
    if ("error" in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    const body = await request.json();
    const { projectId, amount, adminNotes } = body;

    if (!projectId || !amount) {
      return NextResponse.json({ error: "projectId and amount are required" }, { status: 400 });
    }

    const project = await db.project.findFirst({
      where: { id: projectId , deletedAt: null },
      include: {
        grantAgreement: { select: { id: true } },
        creator: {
          select: {
            id: true,
            whopBankAccount: { select: { id: true } },
          },
        },
      },
    });

    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    // A creator whose campaign was set up on Divinity Payments has bank
    // details there; they are carried over rather than asked for again.
    const whopBankAccount = project.creator.whopBankAccount ?? (await ensureWhopBankAccount(project.creator.id));
    if (!whopBankAccount) {
      return NextResponse.json({ error: "Creator has no bank account on file" }, { status: 400 });
    }

    // What Whop actually collected for this campaign.
    const whopRail = ((await loadProjectRailTotals([projectId])).get(projectId) ?? emptyProjectRails()).whop;

    // Grant Program gate: funds are disbursed as grants, so a settlement
    // cannot be created until the creator has signed the grant agreement.
    if (!project.grantAgreement) {
      return NextResponse.json(
        {
          error: "Grant agreement not signed",
          message:
            "The creator has not signed the Grant Program agreement for this project. They'll see a signing prompt on their dashboard; the settlement can be created once it's signed.",
          code: "GRANT_AGREEMENT_REQUIRED",
        },
        { status: 400 }
      );
    }

    // Create settlement inside a transaction with a pg advisory lock keyed
    // by project id. Without the lock, two concurrent "Create Settlement"
    // clicks (double-click, two admins, retry) would both create separate
    // WhopSettlement rows for the same project — real money, hard to
    // reverse. Inside the lock we also check for an existing non-failed
    // settlement and return 409 instead of creating a second one. Same
    // pattern as admin/payouts/paypal.
    let settlement;
    try {
      settlement = await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`whop-settlement-${projectId}`}))`;

        // Only a settlement still in flight blocks a new one. A COMPLETED
        // settlement used to block too, which made a second payout
        // impossible: late pledges and post-campaign orders left a real
        // remaining balance that could never be paid.
        const inFlight = await tx.whopSettlement.findFirst({
          where: { projectId, status: { in: ["PENDING", "INITIATED", "PROCESSING"] } },
          select: { id: true, status: true },
        });
        if (inFlight) {
          throw new Error("SETTLEMENT_ALREADY_EXISTS");
        }

        // Never pay out more than ever came in. The exact owed figure (after
        // fees and refunds) is what the listing shows as Max; this is the
        // server-side ceiling so a typo can't exceed gross receipts.
        const paid = await tx.whopSettlement.aggregate({
          where: { projectId, status: { in: ["PENDING", "INITIATED", "PROCESSING", "COMPLETED"] } },
          _sum: { amount: true },
        });
        const alreadyPaid = Number(paid._sum.amount ?? 0);
        // Receipts on Whop only: money this campaign holds on another
        // processor is settled from that processor's page.
        const grossRaised = whopRail.raised;
        if (alreadyPaid + Number(amount) > grossRaised + 0.01) {
          throw new Error(`SETTLEMENT_EXCEEDS_RECEIPTS:${(grossRaised - alreadyPaid).toFixed(2)}`);
        }

        return tx.whopSettlement.create({
          data: {
            bankAccountId: whopBankAccount.id,
            projectId,
            projectName: project.title,
            amount,
            status: "PENDING",
            adminNotes: adminNotes || null,
            processedBy: authResult.user.id,
          },
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("SETTLEMENT_EXCEEDS_RECEIPTS:")) {
        return NextResponse.json(
          { error: `That would pay out more than the campaign took in. At most $${err.message.split(":")[1]} can still be settled.` },
          { status: 400 }
        );
      }
      if (err instanceof Error && err.message === "SETTLEMENT_ALREADY_EXISTS") {
        return NextResponse.json(
          { error: "A Whop settlement for this project is still in flight — complete or fail it before creating another" },
          { status: 409 }
        );
      }
      throw err;
    }

    adminPayoutsWhopLogger.info({ settlementId: settlement.id, projectId, amount }, "Whop settlement created");

    return NextResponse.json({ success: true, settlement });
  } catch (error) {
    adminPayoutsWhopLogger.error({ err: formatError(error) }, "Error creating Whop settlement:");
    return NextResponse.json({ error: "Failed to create settlement" }, { status: 500 });
  }
}

// PATCH - advance a Whop settlement through its lifecycle.
//
// This handler did not exist. A Whop settlement was created as PENDING by the
// POST above and then had no way to move: the admin UI renders PENDING /
// INITIATED / PROCESSING as one "Processing" badge, so a freshly created
// settlement appeared to spin forever with the creator's money never marked
// paid. Mirrors the DivinityCoin payouts state machine.
export async function PATCH(request: NextRequest) {
  try {
    const authResult = await requireAdmin();
    if ('error' in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    const body = await request.json();
    const { settlementId, action, adminNotes } = body;

    if (!settlementId || !action) {
      return NextResponse.json(
        { error: "Settlement ID and action are required" },
        { status: 400 }
      );
    }

    const settlement = await db.whopSettlement.findUnique({ where: { id: settlementId } });
    if (!settlement) {
      return NextResponse.json({ error: "Settlement not found" }, { status: 404 });
    }

    // Each transition carries the statuses it may run from, applied as a CAS
    // filter below so two admins (or a double-click) can't both apply it.
    let updateData: Record<string, unknown> = {};
    let allowedFromStatuses: string[] = [];

    switch (action) {
      case "INITIATE":
        if (settlement.status !== "PENDING") {
          return NextResponse.json(
            { error: "Only pending settlements can be initiated" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PENDING"];
        updateData = {
          status: "INITIATED",
          initiatedAt: new Date(),
          processedBy: authResult.user.id,
          adminNotes: adminNotes || settlement.adminNotes,
        };
        break;

      case "PROCESS":
        if (settlement.status !== "PENDING" && settlement.status !== "INITIATED") {
          return NextResponse.json(
            { error: "Only pending or initiated settlements can be processed" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PENDING", "INITIATED"];
        updateData = {
          status: "PROCESSING",
          processedAt: new Date(),
          processedBy: authResult.user.id,
          adminNotes: adminNotes || settlement.adminNotes,
        };
        break;

      case "COMPLETE":
        // Allow completing straight from PENDING/INITIATED too: wires are sent
        // out of band, and existing stuck rows never got an intermediate state.
        if (settlement.status === "COMPLETED" || settlement.status === "CANCELLED") {
          return NextResponse.json(
            { error: "Settlement is already finalised" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PENDING", "INITIATED", "PROCESSING", "FAILED"];
        updateData = {
          status: "COMPLETED",
          completedAt: new Date(),
          processedBy: authResult.user.id,
          adminNotes: adminNotes || settlement.adminNotes,
        };
        break;

      case "FAIL":
        if (settlement.status === "COMPLETED" || settlement.status === "CANCELLED") {
          return NextResponse.json(
            { error: "Cannot fail completed or cancelled settlements" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PENDING", "INITIATED", "PROCESSING", "FAILED"];
        updateData = {
          status: "FAILED",
          failedAt: new Date(),
          failureReason: adminNotes || "Settlement failed",
          adminNotes: adminNotes || settlement.adminNotes,
        };
        break;

      case "CANCEL":
        if (settlement.status === "COMPLETED") {
          return NextResponse.json(
            { error: "Cannot cancel completed settlements" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PENDING", "INITIATED", "PROCESSING", "FAILED", "CANCELLED"];
        updateData = {
          status: "CANCELLED",
          adminNotes: adminNotes || settlement.adminNotes,
        };
        break;

      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    const cas = await db.whopSettlement.updateMany({
      where: { id: settlementId, status: { in: allowedFromStatuses } },
      data: updateData,
    });
    if (cas.count === 0) {
      return NextResponse.json(
        { error: "Settlement status changed concurrently. Please refresh and retry." },
        { status: 409 }
      );
    }

    const updatedSettlement = await db.whopSettlement.findUnique({ where: { id: settlementId } });
    adminPayoutsWhopLogger.info({ settlementId, action }, "Whop settlement updated");

    return NextResponse.json({ success: true, settlement: updatedSettlement });
  } catch (error) {
    adminPayoutsWhopLogger.error({ err: formatError(error) }, "Error updating Whop settlement:");
    return NextResponse.json({ error: "Failed to update settlement" }, { status: 500 });
  }
}
