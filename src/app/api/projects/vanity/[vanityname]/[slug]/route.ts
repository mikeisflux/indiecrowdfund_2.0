import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const projectsVanityLogger = logger.child({ module: "projects-vanity" });
import { db } from "@/lib/db";
import { unlockThreshold, type UnlockAmount } from "@/lib/rewards/unlock";
import { auth } from "@/lib/auth";
import { getProjectStats, getProjectFundingSeries } from "@/lib/stats";
import { checkoutProcessorFor } from "@/lib/payments/processor-policy";
import { resolveCampaignDisplay } from "@/lib/currency";
import { hasActiveCheckoutInvite, inviteBlockedReason } from "@/lib/pledges/checkout-invite";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ vanityname: string; slug: string }> }
) {
  try {
    const { vanityname, slug } = await params;

    // Get current user session (optional - for showing secret rewards to creators/admins)
    const session = await auth();
    const userId = session?.user?.id;
    const userRole = session?.user?.role;

    // Get secret token from query params (for accessing secret rewards)
    const { searchParams } = new URL(req.url);
    const secretToken = searchParams.get("secret");

    // First, find the creator by vanity URL (exclude soft-deleted users)
    const creator = await db.user.findFirst({
      where: { vanityUrl: vanityname, deletedAt: null },
      select: { id: true },
    });

    if (!creator) {
      return NextResponse.json({ error: "Creator not found" }, { status: 404 });
    }

    const project = await db.project.findFirst({
      where: {
        slug: slug,
        creatorId: creator.id,
        deletedAt: null,
      },
      include: {
        creator: {
          select: {
            id: true,
            name: true,
            image: true,
            bio: true,
            location: true,
            vanityUrl: true,
            // Drives the BANNED stamp on the campaign page.
            bannedAt: true,
            _count: {
              select: {
                createdProjects: true,
                pledges: true,
              },
            },
          },
        },
        rewards: {
          include: {
            // projectItem carries endedAt — an ended item must drop out of a
            // reward's "includes" list, and RewardItem itself has no such flag.
            items: { include: { projectItem: { select: { endedAt: true } } } },
            // Count BOTH completed and pending pledges as "backers" so
            // the per-reward count matches Project.backerCount, which
            // also includes pending. AoN campaigns hold pledges in
            // PENDING (cards in vault) until the goal is hit — they're
            // real backers from a "people who pledged" standpoint even
            // before payment fires.
            _count: {
              select: {
                pledges: {
                  where: {
                    deletedAt: null,
                    OR: [
                      { status: "COMPLETED" },
                      { status: "PENDING", confirmationEmailSent: true },
                    ],
                  },
                },
              },
            },
            // Avatar display stays limited to COMPLETED so we don't
            // surface backers whose pledge could still fail at charge.
            pledges: {
              where: {
                status: "COMPLETED",
              },
              take: 5,
              orderBy: { createdAt: "desc" },
              select: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    image: true,
                  },
                },
              },
            },
          },
          orderBy: [{ displayOrder: { sort: "asc", nulls: "last" } }, { amount: "asc" }],
        },
        updates: {
          where: { status: "PUBLISHED" },
          orderBy: { publishedAt: "desc" },
          take: 50,
        },
        _count: {
          select: {
            updates: { where: { status: "PUBLISHED" } },
            pledges: true,
            followers: true,
            comments: true,
          },
        },
      },
    });

    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    // Restrict access to DRAFT/SUBMITTED projects — only creator, admin,
    // or an ACCEPTED ProjectCollaborator may preview, UNLESS the creator
    // has explicitly flipped prelaunchActive=true. In that case the
    // project opts into public visibility for its /prelaunch page even
    // before launch, which is how the home page's "Projects in
    // Prelaunch" section links work.
    const isCreatorOrAdmin =
      userId === project.creatorId ||
      userRole === "ADMIN" ||
      userRole === "SUPER_ADMIN";

    let isCollaborator = false;
    if (!isCreatorOrAdmin && userId) {
      const userEmail = session?.user?.email?.toLowerCase();
      const collab = await db.projectCollaborator.findFirst({
        where: {
          projectId: project.id,
          status: "ACCEPTED",
          OR: [
            { userId },
            ...(userEmail ? [{ email: { equals: userEmail, mode: "insensitive" as const } }] : []),
          ],
        },
        select: { id: true },
      });
      isCollaborator = !!collab;
    }

    if (
      (project.status === "DRAFT" || project.status === "SUBMITTED") &&
      !isCreatorOrAdmin &&
      !isCollaborator &&
      !project.prelaunchActive
    ) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    // Calculate days remaining
    let daysRemaining = 0;
    if (project.endDate) {
      const now = new Date();
      const end = new Date(project.endDate);
      daysRemaining = Math.max(0, Math.ceil((end.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
    }

    // Always calculate live stats from pledges
    // Daily funding curve for the campaign page. Same counting rule as the
    // headline total above, so the curve's last point matches it. Runs
    // alongside the stats query rather than after it — neither depends on the
    // other, and this is the public page's critical path.
    const fundingSeriesPromise = getProjectFundingSeries(project.id, {
      status: project.status,
      launchedAt: project.launchedAt,
    });

    const liveStats = await getProjectStats(project.id, {
      status: project.status,
      goalAmount: project.goalAmount,
    });

    // Checkout invite: a signed-in viewer the creator invited to finish a
    // failed checkout sees this closed campaign as open. Looked up only
    // when the campaign has ended, for a signed-in viewer.
    const campaignHasEnded = !!(project.endDate && new Date(project.endDate) < new Date());
    const invitedCheckout =
      !!userId &&
      (campaignHasEnded || project.status === "FUNDED") &&
      inviteBlockedReason(project, liveStats.currentAmount) === null &&
      (await hasActiveCheckoutInvite(userId, project.id));


    const fundingSeries = await fundingSeriesPromise;

    // Fetch creator rating aggregation
    const ratingAgg = await db.backerReview.aggregate({
      where: {
        creatorId: project.creator.id,
        isPublished: true,
        isHidden: false,
        overallRating: { not: null },
      },
      _avg: {
        overallRating: true,
        deliveryRating: true,
        qualityRating: true,
        communicationRating: true,
      },
      _count: { overallRating: true },
    });

    // Transform to the expected format - include ALL fields needed for editing
    const formattedProject = {
      id: project.id,
      title: project.title,
      subtitle: project.subtitle || "",
      slug: project.slug,
      // Categories
      category: project.category,
      subcategory: project.subcategory || "",
      secondaryCategory: project.secondaryCategory || "",
      secondarySubcategory: project.secondarySubcategory || "",
      // Location & Media
      location: project.location || "",
      imageUrl: project.imageUrl || "",
      videoUrl: project.videoUrl || "",
      isProjectWeLove: !!project.isStaffPick,
      updatesCount: project._count?.updates ?? 0,
      // Story
      description: project.description,
      risks: project.risks,
      usesAI: project.usesAI,
      faqs: (project.faqs as { question: string; answer: string }[]) || [],
      // Funding — always calculate live from pledges (never use stale stored fields)
      goalAmount: Number(project.goalAmount),
      currentAmount: liveStats.currentAmount,
      backerCount: liveStats.backerCount,
      // Localized currency display. Server-resolved here so the
      // page can render the creator's local currency + the USD
      // equivalent without doing any FX lookup on the client.
      // For US / unknown locations this returns USD-only and
      // showUsdSecondary=false; for non-US locations (e.g. Blue
      // Orchid Books in Doncaster, England) it returns GBP
      // primary + USD secondary, etc.
      currentAmountDisplay: await resolveCampaignDisplay(project.location, liveStats.currentAmount, project.currency),
      goalAmountDisplay: await resolveCampaignDisplay(project.location, Number(project.goalAmount), project.currency),
      // Duration
      durationType: project.durationType,
      durationDays: project.durationDays,
      endDate: project.endDate,
      launchDate: project.launchDate,
      launchedAt: project.launchedAt,
      layoutVersion: project.layoutVersion ?? 1,
      previewPdfUrl: project.previewPdfUrl ?? null,
      fundingSeries,
      daysRemaining,
      // Payment settings
      projectType: project.projectType,
      campaignType: project.campaignType,
      paymentProcessor: project.paymentProcessor,
      // Where a pledge made right now will be charged (routing policy). The
      // pledge page renders its payment form from this. paymentProcessor
      // stays the stored value: the campaign editor saves it back.
      checkoutProcessor: await checkoutProcessorFor(project, liveStats.currentAmount),
      hasAdultContent: project.hasAdultContent,
      hasRiskyContent: project.hasRiskyContent,
      promoContentSfw: project.promoContentSfw,
      allowRetailerPledges: project.allowRetailerPledges,
      retailerDiscount: project.retailerDiscount,
      retailerMinQuantity: project.retailerMinQuantity,
      // Promotion settings
      prelaunchActive: project.prelaunchActive,
      prelaunchDescription: project.prelaunchDescription || "",
      customReferralTags: project.customReferralTags || [],
      googleAnalyticsId: project.googleAnalyticsId || "",
      metaPixelId: project.metaPixelId || "",
      // Status
      status: project.status,
      // Pre-order store: the campaign has ended but the creator keeps
      // taking orders. Computed with the same rule the pledge API
      // enforces, so the page never shows a Pre-order button the
      // checkout would reject.
      acceptingPreOrders:
        (!!project.preOrdersEnabled &&
          !!(project.endDate && new Date(project.endDate) < new Date()) &&
          (project.status === "LIVE" || project.status === "FUNDED") &&
          (project.campaignType === "KEEP_IT_ALL" ||
            project.status === "FUNDED" ||
            liveStats.currentAmount >= Number(project.goalAmount))) ||
        invitedCheckout,
      // This viewer holds a creator's invite to finish a failed checkout,
      // so the closed campaign is open for them alone.
      invitedCheckout,
      // Creator
      creatorId: project.creatorId,
      creator: {
        creatorBanned: !!project.creator.bannedAt,
        id: project.creator.id,
        name: project.creator.name || "Creator",
        image: project.creator.image || "",
        bio: project.creator.bio || "",
        location: project.creator.location || "",
        vanityUrl: project.creator.vanityUrl || "",
        projectsCreated: project.creator._count.createdProjects,
        projectsBacked: project.creator._count.pledges,
        ratings: {
          avg: {
            overall: ratingAgg._avg.overallRating ? Number(ratingAgg._avg.overallRating.toFixed(1)) : null,
            delivery: ratingAgg._avg.deliveryRating ? Number(ratingAgg._avg.deliveryRating.toFixed(1)) : null,
            quality: ratingAgg._avg.qualityRating ? Number(ratingAgg._avg.qualityRating.toFixed(1)) : null,
            communication: ratingAgg._avg.communicationRating ? Number(ratingAgg._avg.communicationRating.toFixed(1)) : null,
          },
          count: ratingAgg._count.overallRating,
        },
      },
      // Updates and comments
      updates: project.updates.map((u: { id: string; title: string; content: string; publishedAt: Date | null; createdAt: Date }) => ({
        id: u.id,
        title: u.title,
        content: u.content,
        createdAt: u.publishedAt || u.createdAt,
      })),
      comments: project._count.comments,
      followers: project._count.followers,
    };

    // Transform rewards - include ALL fields needed for editing
    interface RewardItem {
      id: string;
      projectItemId: string | null;
      title: string;
      description: string | null;
      imageUrl: string | null;
      /** Joined from ProjectItem; set once the creator ends the item. */
      projectItem?: { endedAt: Date | null } | null;
    }
    interface RewardPledge {
      user: {
        id: string;
        name: string | null;
        image: string | null;
      };
    }
    interface Reward {
      id: string;
      type: string;
      title: string;
      description: string;
      amount: number;
      category: string | null;
      estimatedDelivery: Date | null;
      shippingType: string;
      shippingCountries: string[];
      shippingCost: Record<string, number> | null;
      quantityAvailable: number | null;
      quantityClaimed: number;
      unlockAtAmount: unknown;
      visibility: string;
      secretToken: string | null;
      imageUrl: string | null;
      items: RewardItem[];
      isEnded: boolean;
      endedAt: Date | null;
      _count?: { pledges: number };
      pledges?: RewardPledge[];
    }

    // Filter secret rewards - only show if:
    // 1. User is the creator
    // 2. User is an admin/superadmin
    // 3. User has the secret token
    const isCreator = userId === project.creator.id;
    const isAdmin = userRole === "ADMIN" || userRole === "SUPER_ADMIN";

    // An ended reward stays in the database for record keeping — backers who
    // already have one keep it on their pledge page, and the creator still sees
    // it in the builder — but it is gone from the campaign page for EVERYONE,
    // the creator included.
    //
    // No creator/admin exception here, deliberately. The builder loads rewards
    // from /api/projects/slug/[slug], not from this route, so an exception buys
    // the creator nothing except seeing a tier on their own public page that no
    // backer can see — which reads as the End button having failed.
    //
    // POST /api/pledges already rejects ended rewards, so leaving them visible
    // only ever produced a tier a backer could pick and then be refused at
    // checkout.
    const visibleRewards = project.rewards.filter((r: Reward) => {
      if (r.isEnded) return false;

      // Always show PUBLIC rewards
      if (r.visibility === "PUBLIC") return true;

      // Show SECRET rewards only if user is creator, admin, or has the token
      if (r.visibility === "SECRET") {
        if (isCreator || isAdmin) return true;
        if (secretToken && r.secretToken === secretToken) return true;
        return false;
      }

      return true;
    });

    const formattedRewards = visibleRewards.map((r: Reward) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      description: r.description,
      amount: Number(r.amount),
      // Grouping label for the campaign-page filter pills (layout v2).
      category: r.category,
      estimatedDelivery: r.estimatedDelivery,
      shippingType: r.shippingType,
      shippingCountries: r.shippingCountries || [],
      // Digital rewards have nothing to ship, so a leftover country list
      // (importers and the builder both default it to ["US"]) must not be
      // rendered as "Ships to: US" — backers read that as US-only and
      // stopped pledging from abroad. Nothing gates on this field.
      shippingLocation:
        r.shippingType === "NO_SHIPPING"
          ? null
          : r.shippingCountries.length > 0
            ? r.shippingCountries.join(", ")
            : "Worldwide",
      shippingCost: (r.shippingCost as Record<string, number>) || {},
      quantityAvailable: r.quantityAvailable,
      quantityClaimed: r.quantityClaimed || 0,
      // Stretch-goal lock. Decimal -> number so the client can compare it
      // against the raised total without importing Prisma's Decimal.
      unlockAtAmount: unlockThreshold(r.unlockAtAmount as UnlockAmount),
      backerCount: r._count?.pledges || 0,
      // Include recent backer avatars for display
      backers: (r.pledges || []).map((p: RewardPledge) => ({
        id: p.user.id,
        name: p.user.name || "Backer",
        image: p.user.image || null,
      })),
      visibility: r.visibility || "PUBLIC",
      // Only include secretToken for creators/admins (so they can share the link)
      secretToken: (isCreator || isAdmin) ? r.secretToken : undefined,
      imageUrl: r.imageUrl || "",
      items: r.items
        // Same rule as the reward itself: an ended item is no longer part of
        // what a new backer is being offered, so it drops out of the list.
        .filter((i: RewardItem) => !i.projectItem?.endedAt)
        .map((i: RewardItem) => ({
          id: i.id,
          projectItemId: i.projectItemId, // Include reference to ProjectItem for checkbox matching
          title: i.title,
          description: i.description || "",
          imageUrl: i.imageUrl || "",
          quantity: 1,
        })),
      isEnded: r.isEnded || false,
      endedAt: r.endedAt,
    }));

    // Separate tiers, addons and stretch goals
    const tiers = formattedRewards.filter((r: { type: string }) => r.type === "TIER");
    const addons = formattedRewards.filter((r: { type: string }) => r.type === "ADDON");
    // Stretch goals are milestones, not purchasables — they render in their
    // own row and must never reach the reward grid or the add-on step.
    const stretchGoals = formattedRewards.filter(
      (r: { type: string }) => r.type === "STRETCH_GOAL"
    );

    return NextResponse.json({
      project: formattedProject,
      rewards: tiers,
      addons,
      stretchGoals,
    });
  } catch (error) {
    projectsVanityLogger.error({ err: formatError(error) }, "Get project by vanity URL error:");
    return NextResponse.json(
      { error: "Failed to fetch project" },
      { status: 500 }
    );
  }
}
