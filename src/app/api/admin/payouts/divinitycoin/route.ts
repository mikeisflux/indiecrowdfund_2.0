import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const adminPayoutsDivinitycoinLogger = logger.child({ module: "admin-payouts-divinitycoin" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { sendPayoutCreatedEmail } from "@/lib/notifications/email-templates";
import { loadChargebackCards } from "@/lib/payouts/chargeback-card-summary";
import { computeDcPayoutMath, loadRecoveredCredits, applyRecoveredCredits, loadCreatorFundedRefunds } from "@/lib/payouts/project-balance";
import {
  calculateDivinityCoinOwed,
  remainingToSettle,
  COMMITTED_SETTLEMENT_STATUSES,
  SETTLEMENT_ROUNDING_TOLERANCE,
} from "@/lib/payouts/divinitycoin-owed";

// Force dynamic - this route uses auth/headers
export const dynamic = "force-dynamic";

// Helper to check admin role
async function requireAdmin() {
  const session = await auth();

  if (!session?.user?.id) {
    return { error: "Unauthorized", status: 401 };
  }

  const user = await db.user.findFirst({
    where: { id: session.user.id, deletedAt: null },
    select: { role: true }
  });

  if (user?.role !== "SUPER_ADMIN") {
    return { error: "Forbidden - Super Admin access required", status: 403 };
  }

  return { user: session.user };
}

// GET - Fetch DivinityCoin projects that need payouts + creator marketplace balances
export async function GET(request: NextRequest) {
  try {
    const authResult = await requireAdmin();
    if ('error' in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search");
    const status = searchParams.get("status"); // pending, settled, processing, all

    // Build where clause for manually-settled DivinityCoin projects.
    // PayPal/Whop have their own dedicated tabs/endpoints because they
    // have different settlement flows. Stripe-Connect-based legacy
    // projects pay out automatically and don't appear here.
    // Include FUNDED/FAILED projects AND LIVE projects that ended with
    // goal met (safety net for before the cron transitions status).
    const now = new Date();
    const where: Record<string, unknown> = {
      paymentProcessor: "DIVINITYCOIN",
      deletedAt: null,
      OR: [
        { status: { in: ["FUNDED", "FAILED"] } },
        {
          status: "LIVE",
          fundedAt: { not: null },
          endDate: { lt: now },
        },
      ],
    };

    if (search) {
      // Wrap existing OR + search in an AND to combine them properly
      where.AND = [
        {
          OR: [
            { title: { contains: search, mode: "insensitive" } },
            { creator: { name: { contains: search, mode: "insensitive" } } },
            { creator: { email: { contains: search, mode: "insensitive" } } },
          ],
        },
      ];
    }

    // Fetch DC projects with creator info and bank accounts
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
            role: true,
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
          where: {
            status: "COMPLETED",
            deletedAt: null,
          },
          select: {
            id: true,
            amount: true,
          },
        },
        divinityCoinSettlements: {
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

    // Fetch refund data for all projects in batch
    const projectIds = projects.map((p) => p.id);

    // Chargeback protection cards (project-level with account-level
    // fallback) — the recoup target the dialog shows next to the money.
    const chargebackCards = await loadChargebackCards(
      projectIds,
      [...new Set(projects.map((p) => p.creator.id))]
    );

    // Money already collected from the creator's card (or written off as an
    // internal loss on admin-owned campaigns) is credited back into the
    // balance so a recouped chargeback doesn't still read "owes back".
    const [recoveredCredits, writeOffRows, openRecoupRows, fundedRefunds] = await Promise.all([
      loadRecoveredCredits(projectIds),
      db.chargebackRecoup.findMany({
        where: { projectId: { in: projectIds }, status: "WRITTEN_OFF" },
        select: { projectId: true, amount: true },
      }),
      db.chargebackRecoup.findMany({
        where: { projectId: { in: projectIds }, status: { in: ["PENDING", "FAILED", "HELD_BACK"] } },
        select: { projectId: true, amount: true },
      }),
      // Refunds the creator funded from their card after the campaign
      // closed. Their balanceCredit is already inside recoveredCredits.
      loadCreatorFundedRefunds(projectIds),
    ]);
    const writtenOffByProject = new Map<string, number>();
    for (const w of writeOffRows) {
      writtenOffByProject.set(w.projectId, Math.round(((writtenOffByProject.get(w.projectId) || 0) + Number(w.amount)) * 100) / 100);
    }
    const openRecoupByProject = new Map<string, number>();
    for (const o of openRecoupRows) {
      openRecoupByProject.set(o.projectId, Math.round(((openRecoupByProject.get(o.projectId) || 0) + Number(o.amount)) * 100) / 100);
    }

    // Get fully refunded pledges per project
    const refundedPledges = await db.pledge.findMany({
      where: {
        projectId: { in: projectIds },
        status: "REFUNDED",
        deletedAt: null,
      },
      select: {
        id: true,
        projectId: true,
        amount: true,
        lastFailureReason: true,
        updatedAt: true,
        user: { select: { name: true, email: true } },
      },
    });

    // Get all refund activities (both full and partial) per project
    const refundActivities = await db.fulfillmentActivity.findMany({
      where: {
        projectId: { in: projectIds },
        type: "REFUND_ISSUED",
      },
      select: {
        id: true,
        projectId: true,
        title: true,
        description: true,
        metadata: true,
        pledgeId: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });

    // Group refund data by project
    const refundsByProject = new Map<string, {
      fullRefundTotal: number;
      fullRefundCount: number;
      partialRefundTotal: number;
      partialRefundCount: number;
      totalRefunded: number;
      refunds: Array<{
        id: string;
        type: "full" | "partial";
        amount: number;
        backerName: string | null;
        backerEmail: string;
        reason: string | null;
        date: string;
      }>;
    }>();

    for (const projectId of projectIds) {
      const projectRefundedPledges = refundedPledges.filter((p) => p.projectId === projectId);
      const projectRefundActivities = refundActivities.filter((a: { projectId: string }) => a.projectId === projectId);

      let fullRefundTotal = 0;
      let partialRefundTotal = 0;
      const refunds: Array<{
        id: string;
        type: "full" | "partial";
        amount: number;
        backerName: string | null;
        backerEmail: string;
        reason: string | null;
        date: string;
      }> = [];

      // Track full refunds from REFUNDED pledges
      for (const pledge of projectRefundedPledges) {
        const amount = Number(pledge.amount);
        fullRefundTotal += amount;
        refunds.push({
          id: pledge.id,
          type: "full",
          amount,
          backerName: pledge.user.name,
          backerEmail: pledge.user.email,
          reason: pledge.lastFailureReason,
          date: pledge.updatedAt.toISOString(),
        });
      }

      // Track partial refunds from FulfillmentActivity
      for (const activity of projectRefundActivities) {
        const meta = activity.metadata as Record<string, unknown> | null;
        if (meta?.isPartialRefund) {
          const amount = Number(meta.refundAmount || 0);
          if (amount > 0) {
            partialRefundTotal += amount;
            refunds.push({
              id: activity.id,
              type: "partial",
              amount,
              backerName: null,
              backerEmail: "",
              reason: activity.description || null,
              date: activity.createdAt.toISOString(),
            });
          }
        }
      }

      // Sort refunds by date descending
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

    // Fetch platform fee from settings (not hardcoded)
    const platformSettings = await db.platformSettings.findUnique({
      where: { id: "default" },
      select: { platformFee: true },
    });
    const configuredPlatformFeeRate = platformSettings?.platformFee ? Number(platformSettings.platformFee) / 100 : 0.03;

    // Calculate stats and format the response
    const formattedProjects = projects.map((project) => {
      // Calculate total raised from completed pledges
      // Note: Full refunds (REFUNDED status) are already excluded from this query
      const totalRaised = project.pledges.reduce(
        (sum: number, pledge: { id: string; amount: unknown }) => sum + Number(pledge.amount),
        0
      );

      // Get refund data for this project
      const projectRefunds = refundsByProject.get(project.id) || {
        fullRefundTotal: 0,
        fullRefundCount: 0,
        partialRefundTotal: 0,
        partialRefundCount: 0,
        totalRefunded: 0,
        refunds: [],
      };

      const settlements = project.divinityCoinSettlements || [];
      const completedSettlements = settlements.filter(
        (x: { status: string }) => x.status === "COMPLETED"
      );
      const amountSettled = completedSettlements.reduce(
        (sum: number, x: { amount: unknown }) => sum + Number(x.amount),
        0
      );
      const pendingSettlements = settlements.filter(
        (x: { status: string }) => x.status === "PENDING" || x.status === "PROCESSING" || x.status === "INITIATED"
      );
      const hasPendingSettlement = pendingSettlements.length > 0;

      // Same math the recovery scan uses, so the red figure here is the
      // figure that gets charged to the creator's card.
      const backerCount = project.pledges.length;
      const math = computeDcPayoutMath({
        totalRaised,
        partialRefundTotal: projectRefunds.partialRefundTotal,
        backerCount,
        bankCountry: project.creator.divinityCoinBankAccount?.bankCountry,
        platformFeeRate: configuredPlatformFeeRate,
        amountSettled,
        recoveredCredit: recoveredCredits.get(project.id)?.charged || 0,
        writtenOffCredit: recoveredCredits.get(project.id)?.writtenOff || 0,
      });
      const { effectiveRevenue, partnerFee, platformFee, totalFees, amountOwed, remainingAmount } = math;
      const processorFee = Math.round(effectiveRevenue * 0.03 * 100) / 100;
      const perTransactionFee = Math.round(0.3 * backerCount * 100) / 100;
      const intlFees = {
        bankCountry: math.bankCountry,
        isInternational: math.isInternational,
        wireFee: math.wireFee,
        currencyConversionFee: math.currencyConversionFee,
      };
      const recoupHoldback = openRecoupByProject.get(project.id) || 0;
      const writtenOff = writtenOffByProject.get(project.id) || 0;

      const bankAccount = project.creator.divinityCoinBankAccount;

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
        paymentProcessor: project.paymentProcessor,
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
        recoupHoldback,
        writtenOff,
        remainingAmount,
        backerCount,
        creatorIsAdmin: project.creator.role === "ADMIN" || project.creator.role === "SUPER_ADMIN",
        hasBank: !!bankAccount,
        bankVerified: bankAccount?.isVerified || false,
        hasPendingSettlement,
        // Refund tracking
        totalRefunded: projectRefunds.totalRefunded,
        fullRefundTotal: projectRefunds.fullRefundTotal,
        fullRefundCount: projectRefunds.fullRefundCount,
        partialRefundTotal: projectRefunds.partialRefundTotal,
        partialRefundCount: projectRefunds.partialRefundCount,
        refunds: projectRefunds.refunds,
        creatorFundedRefunds: fundedRefunds.get(project.id) ?? [],
        // Settlement status: negative remaining means creator was overpaid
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
            ? {
                id: bankAccount.id,
                bankName: bankAccount.bankNameDisplay,
                accountLastFour: bankAccount.accountLastFour,
                accountType: bankAccount.accountType,
                isVerified: bankAccount.isVerified,
              }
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

    // Filter by settlement status if provided
    let filteredProjects = formattedProjects;
    if (status === "pending") {
      filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "pending");
    } else if (status === "settled") {
      filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "settled");
    } else if (status === "processing") {
      filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "processing");
    } else if (status === "overpaid") {
      filteredProjects = formattedProjects.filter((p) => p.settlementStatus === "overpaid");
    }

    // Calculate summary stats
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

    // Fetch creator balances from marketplace sales (via books → purchases)
    const creatorsWithSales = await db.user.findMany({
      where: {
        marketplaceBooks: {
          some: {
            purchases: {
              some: {
                status: "COMPLETED",
              },
            },
          },
        },
      },
      select: {
        id: true,
        name: true,
        email: true,
        image: true,
        divinityCoinBankAccount: {
          select: {
            id: true,
            bankNameDisplay: true,
            accountLastFour: true,
            accountType: true,
            isVerified: true,
          },
        },
        createdProjects: {
          where: {
            deletedAt: null,
            status: { in: ["FUNDED", "LIVE"] },
          },
          select: {
            id: true,
            title: true,
            status: true,
            currentAmount: true,
          },
        },
        marketplaceBooks: {
          select: {
            purchases: {
              where: {
                status: "COMPLETED",
              },
              select: {
                id: true,
                amount: true,
                creatorPayout: true,
              },
            },
          },
        },
      },
    });

    const creatorBalances = creatorsWithSales
      .map((creator) => {
        // Flatten all purchases across creator's books
        const allPurchases = creator.marketplaceBooks.flatMap(
          (book: { purchases: { id: string; amount: number; creatorPayout: number }[] }) => book.purchases
        );

        const totalMarketplaceSales = allPurchases.reduce(
          (sum: number, s: { amount: number }) => sum + Number(s.amount),
          0
        );
        const totalCreatorEarnings = allPurchases.reduce(
          (sum: number, s: { creatorPayout: number }) => sum + Number(s.creatorPayout),
          0
        );

        const projectEarnings = creator.createdProjects.reduce(
          (sum: number, p: { currentAmount: number | null }) => sum + Number(p.currentAmount || 0),
          0
        );

        const bankAccount = creator.divinityCoinBankAccount;

        return {
          id: creator.id,
          name: creator.name,
          email: creator.email,
          image: creator.image,
          balance: totalCreatorEarnings,
          projectCount: creator.createdProjects.length,
          projectEarnings,
          projects: creator.createdProjects.map((p: { id: string; title: string; status: string; currentAmount: number | null }) => ({
            id: p.id,
            title: p.title,
            status: p.status,
            amount: Number(p.currentAmount || 0),
          })),
          marketplaceSales: {
            totalAmount: totalMarketplaceSales,
            creatorEarnings: totalCreatorEarnings,
            count: allPurchases.length,
          },
          hasBank: !!bankAccount,
          bankVerified: bankAccount?.isVerified || false,
          bankAccount: bankAccount
            ? {
                id: bankAccount.id,
                bankName: bankAccount.bankNameDisplay,
                accountLastFour: bankAccount.accountLastFour,
                accountType: bankAccount.accountType,
                isVerified: bankAccount.isVerified,
              }
            : null,
          settlements: [],
        };
      })
      .filter((c) => c.balance > 0);

    const balanceStats = {
      totalCreatorsWithBalance: creatorBalances.length,
      totalBalance: creatorBalances.reduce((sum, c) => sum + c.balance, 0),
      creatorsWithoutBank: creatorBalances.filter((c) => !c.hasBank).length,
    };

    return NextResponse.json({
      projects: filteredProjects,
      stats,
      creatorBalances,
      balanceStats,
    });
  } catch (error) {
    adminPayoutsDivinitycoinLogger.error({ err: formatError(error) }, "Error fetching payouts:");
    return NextResponse.json(
      { error: "Failed to fetch payouts" },
      { status: 500 }
    );
  }
}

// POST - Create a DivinityCoin settlement for a project
export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAdmin();
    if ('error' in authResult) {
      return NextResponse.json({ error: authResult.error }, { status: authResult.status });
    }

    const body = await request.json();
    const { projectId, amount, adminNotes } = body;

    if (typeof amount !== "number" || isNaN(amount) || amount <= 0) {
      return NextResponse.json(
        { error: "Amount must be a positive number" },
        { status: 400 }
      );
    }

    // Creator-balance payout (marketplace / IndieKit earnings, no
    // project). The Creator Balances tab sent this for months and got
    // "Project ID is required" every time — no route handled it.
    if (body.type === "BALANCE_PAYOUT") {
      const creatorId = body.creatorId as string | undefined;
      if (!creatorId) {
        return NextResponse.json({ error: "Creator ID is required" }, { status: 400 });
      }
      const creator = await db.user.findFirst({
        where: { id: creatorId, deletedAt: null },
        select: {
          id: true,
          name: true,
          email: true,
          divinityCoinBankAccount: { select: { id: true } },
          marketplaceBooks: {
            select: {
              purchases: {
                where: { status: "COMPLETED" },
                select: { creatorPayout: true },
              },
            },
          },
        },
      });
      if (!creator) {
        return NextResponse.json({ error: "Creator not found" }, { status: 404 });
      }
      if (!creator.divinityCoinBankAccount) {
        return NextResponse.json({ error: "Creator has no bank account on file" }, { status: 400 });
      }

      // Available = lifetime marketplace earnings minus balance payouts
      // already made (settlements on this bank account with no project).
      const earned = creator.marketplaceBooks
        .flatMap((b: { purchases: { creatorPayout: unknown }[] }) => b.purchases)
        .reduce((sum: number, pu: { creatorPayout: unknown }) => sum + Number(pu.creatorPayout || 0), 0);
      const paidAgg = await db.divinityCoinSettlement.aggregate({
        where: {
          bankAccountId: creator.divinityCoinBankAccount.id,
          projectId: null,
          status: { not: "FAILED" },
        },
        _sum: { amount: true },
      });
      const alreadyPaid = Number(paidAgg._sum.amount || 0);
      const available = Math.round((earned - alreadyPaid) * 100) / 100;
      if (amount > available + 0.005) {
        return NextResponse.json(
          { error: `Amount exceeds the creator's available balance (${available.toFixed(2)})` },
          { status: 400 }
        );
      }

      const settlement = await db.divinityCoinSettlement.create({
        data: {
          bankAccountId: creator.divinityCoinBankAccount.id,
          projectId: null,
          projectName: "Creator balance payout (marketplace/IndieKit)",
          amount,
          status: "COMPLETED",
          completedAt: new Date(),
          adminNotes: adminNotes || null,
          processedBy: authResult.user.id,
        },
      });

      return NextResponse.json({ success: true, settlement });
    }

    if (!projectId) {
      return NextResponse.json(
        { error: "Project ID is required" },
        { status: 400 }
      );
    }

    // Get the project with creator bank account
    const project = await db.project.findFirst({
      where: { id: projectId , deletedAt: null },
      include: {
        grantAgreement: { select: { id: true } },
        creator: {
          include: {
            divinityCoinBankAccount: true,
          },
        },
      },
    });

    if (!project) {
      return NextResponse.json(
        { error: "Project not found" },
        { status: 404 }
      );
    }

    if (project.paymentProcessor !== "DIVINITYCOIN") {
      return NextResponse.json(
        { error: "This endpoint only handles DivinityCoin project payouts." },
        { status: 400 }
      );
    }

    const bankAccount = project.creator.divinityCoinBankAccount;

    if (!bankAccount) {
      return NextResponse.json(
        { error: "Creator has no bank account on file" },
        { status: 400 }
      );
    }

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

    // Fee breakdown for the email, and the inputs to the payout ceiling below.
    const [totalRaised, backerCount, partialRefundActivities] = await Promise.all([
      db.pledge.aggregate({
        where: { projectId, status: "COMPLETED", deletedAt: null },
        _sum: { amount: true },
      }),
      db.pledge.count({
        where: { projectId, status: "COMPLETED", deletedAt: null },
      }),
      // Partial refunds do not change pledge status, so they have to be
      // deducted separately — same source the GET projection reads.
      db.fulfillmentActivity.findMany({
        where: { projectId, type: "REFUND_ISSUED" },
        select: { metadata: true },
      }),
    ]);
    const grossAmount = Number(totalRaised._sum.amount || 0);

    const partialRefundTotal = (partialRefundActivities as { metadata: unknown }[]).reduce(
      (sum, activity) => {
        const meta = activity.metadata as Record<string, unknown> | null;
        if (!meta?.isPartialRefund) return sum;
        const amount = Number(meta.refundAmount || 0);
        return amount > 0 ? sum + amount : sum;
      },
      0
    );
    const payoutPlatformSettings = await db.platformSettings.findUnique({
      where: { id: "default" },
      select: { platformFee: true },
    });
    const payoutPlatformFeeRate = payoutPlatformSettings?.platformFee ? Number(payoutPlatformSettings.platformFee) / 100 : 0.03;
    // DC processor partner rate = 3% flat.
    // (per-transaction fees are not duplicated into the settlement-record breakdown
    // here — that's already netted into amountOwed by the GET projection above.)
    const partnerFee = Math.round(grossAmount * 0.03 * 100) / 100;
    const platformFee = Math.round(grossAmount * payoutPlatformFeeRate * 100) / 100;

    // Create the DivinityCoin settlement record as COMPLETED.
    //
    // Guarded by a transaction-scoped advisory lock keyed to the projectId,
    // and — inside that lock — by a ceiling on how much this project may be
    // paid in total.
    //
    // The ceiling is the fix for a real hole. The only previous guard rejected
    // a settlement of the *identical amount* created in the last 60 seconds,
    // on the reasoning that a retry "would only happen within a second". That
    // is not true of an admin who does not see the first one land and tries
    // again a minute later, of two admins on the same project, or of a stale
    // page re-submitted. Past 60 seconds nothing stopped a second full payout,
    // and the amount was never checked against what had already been sent —
    // the "already settled" subtraction lived only in the GET that draws the
    // screen. Paying a creator twice is money out to a third party and far
    // harder to recover than a double charge.
    //
    // Deliberately a budget rather than a blanket "one payout per project" the
    // way PayPal and Whop work: DC tracks a remaining balance and partial
    // settlements are a supported flow. So multiple settlements stay legal,
    // and the invariant enforced is the one that matters — the total paid can
    // never exceed the total owed.
    const owed = calculateDivinityCoinOwed({
      totalRaised: grossAmount,
      partialRefundTotal,
      backerCount,
      platformFeeRate: payoutPlatformFeeRate,
      bankCountry: bankAccount.bankCountry,
    });


    let settlement;
    try {
      settlement = await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dc-settle-${projectId}`}))`;

        // Read committed settlements INSIDE the lock — reading before it would
        // let two requests both see the same total and both pass.
        const committed = await tx.divinityCoinSettlement.aggregate({
          where: {
            projectId,
            status: { in: [...COMMITTED_SETTLEMENT_STATUSES] },
          },
          _sum: { amount: true },
        });
        const alreadyCommitted = Number(committed._sum.amount || 0);
        // Same credit rule as the listing, so Max in the dialog and the cap
        // here agree to the cent: charged recoups count in full, a write-off
        // only up to the shortfall it was written off against.
        const credits = (await loadRecoveredCredits([projectId])).get(projectId) || { charged: 0, writtenOff: 0 };
        const remaining = applyRecoveredCredits(
          remainingToSettle(owed.amountOwed, alreadyCommitted),
          credits.charged,
          credits.writtenOff
        ).remaining;

        if (remaining <= 0) {
          throw new Error("ALREADY_SETTLED");
        }
        if (Number(amount) > remaining + SETTLEMENT_ROUNDING_TOLERANCE) {
          throw new Error(
            `EXCEEDS_REMAINING:${remaining.toFixed(2)}:${alreadyCommitted.toFixed(2)}`
          );
        }

        return tx.divinityCoinSettlement.create({
          data: {
            bankAccountId: bankAccount.id,
            projectId,
            projectName: project.title,
            amount,
            status: "COMPLETED",
            completedAt: new Date(),
            adminNotes: adminNotes || null,
            processedBy: authResult.user.id,
          },
        });
      });
    } catch (err) {
      if (err instanceof Error && err.message === "ALREADY_SETTLED") {
        return NextResponse.json(
          {
            error:
              "This campaign has already been settled in full. Nothing further is owed.",
          },
          { status: 409 }
        );
      }
      if (err instanceof Error && err.message.startsWith("EXCEEDS_REMAINING:")) {
        const [, remaining, settled] = err.message.split(":");
        return NextResponse.json(
          {
            error:
              `That amount is more than this campaign has left to pay. ` +
              `$${settled} has already been sent; $${remaining} remains.`,
            remaining: Number(remaining),
            alreadySettled: Number(settled),
          },
          { status: 409 }
        );
      }
      if (err instanceof Error && err.message === "DUPLICATE_SETTLEMENT") {
        return NextResponse.json(
          { error: "A settlement for this project and amount was just created. Please refresh before creating another." },
          { status: 409 }
        );
      }
      throw err;
    }

    // Send email notification to creator (fire-and-forget, don't block response)
    if (project.creator.email) sendPayoutCreatedEmail(
      project.creator.email,
      project.creator.name || "Creator",
      project.title,
      `/projects/${project.slug}`,
      grossAmount,
      partnerFee,
      platformFee,
      Number(amount),
      bankAccount.bankNameDisplay || "Bank Account",
      bankAccount.accountLastFour || "****"
    ).catch((emailError) => {
      adminPayoutsDivinitycoinLogger.error({ err: String(emailError) }, "Failed to send payout created email:");
    });

    return NextResponse.json({
      success: true,
      settlement,
      type: "PROJECT_PAYOUT",
    });
  } catch (error) {
    adminPayoutsDivinitycoinLogger.error({ err: formatError(error) }, "Error creating settlement:");
    return NextResponse.json(
      { error: "Failed to create settlement" },
      { status: 500 }
    );
  }
}

// PATCH - Update settlement status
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

    const settlement = await db.divinityCoinSettlement.findUnique({
      where: { id: settlementId },
    });

    if (!settlement) {
      return NextResponse.json(
        { error: "Settlement not found" },
        { status: 404 }
      );
    }

    // Each state transition uses a CAS filter on the current status so
    // two concurrent admin clicks (e.g. double-click, or two admins
    // acting simultaneously) can't both fall through the read-based
    // check above and both apply the transition.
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
        if (settlement.status !== "PROCESSING") {
          return NextResponse.json(
            { error: "Only processing settlements can be completed" },
            { status: 400 }
          );
        }
        allowedFromStatuses = ["PROCESSING"];
        updateData = {
          status: "COMPLETED",
          completedAt: new Date(),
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
        return NextResponse.json(
          { error: "Invalid action" },
          { status: 400 }
        );
    }

    const cas = await db.divinityCoinSettlement.updateMany({
      where: { id: settlementId, status: { in: allowedFromStatuses } },
      data: updateData,
    });
    if (cas.count === 0) {
      return NextResponse.json(
        { error: "Settlement status changed concurrently. Please refresh and retry." },
        { status: 409 }
      );
    }
    const updatedSettlement = await db.divinityCoinSettlement.findUnique({
      where: { id: settlementId },
    });

    return NextResponse.json({
      success: true,
      settlement: updatedSettlement,
    });
  } catch (error) {
    adminPayoutsDivinitycoinLogger.error({ err: formatError(error) }, "Error updating settlement:");
    return NextResponse.json(
      { error: "Failed to update settlement" },
      { status: 500 }
    );
  }
}
