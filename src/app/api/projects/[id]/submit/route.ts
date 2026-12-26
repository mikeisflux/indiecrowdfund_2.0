import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const projectsSubmitLogger = logger.child({ module: "projects-submit" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { moderateContent, analyzeFraud } from "@/lib/ai/anthropic";
import { canUserEditProject } from "@/lib/project-auth";
import { projectHasChargebackCard } from "@/lib/chargeback-card";

// POST - Submit project for review
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await auth();

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const projectId = id;

    // Get the project
    const project = await db.project.findFirst({
      where: { id: projectId , deletedAt: null },
      include: {
        rewards: true,
        creator: {
          select: { id: true, email: true, name: true, vanityUrl: true },
        },
      },
    });

    if (!project || project.deletedAt) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    // Verify ownership or collaborator with edit permission
    const canEdit = await canUserEditProject(projectId, session.user.id, project.creatorId);
    if (!canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Check if project can be submitted (DRAFT for initial submission, APPROVED for re-review after edits)
    if (project.status !== "DRAFT" && project.status !== "APPROVED") {
      return NextResponse.json(
        { error: "Only draft or approved projects can be submitted for review" },
        { status: 400 }
      );
    }

    // Validate required fields
    const validationErrors: string[] = [];

    if (!project.title || project.title.length < 5) {
      validationErrors.push("Project title must be at least 5 characters");
    }

    if (!project.description || project.description.length < 100) {
      validationErrors.push("Project description must be at least 100 characters");
    }

    if (!project.risks || project.risks.length < 50) {
      validationErrors.push("Risks section must be at least 50 characters");
    }

    if (!project.goalAmount || Number(project.goalAmount) < 100) {
      validationErrors.push("Funding goal must be at least $100");
    }

    if (!project.category) {
      validationErrors.push("Project category is required");
    }

    if (!project.imageUrl) {
      validationErrors.push("Project main image is required");
    }

    if (project.rewards.length === 0) {
      validationErrors.push("At least one reward tier is required");
    }

    // Check rewards have required fields (title and price required, description
    // optional). Stretch goals are unlocked, not bought, so they are saved
    // with amount 0 on purpose (rewards-step sets it, the rewards route
    // allows it) and must not trip the price check: a creator with stretch
    // goals could never submit, and the message blamed their reward tiers.
    const invalidRewards = project.rewards.filter(
      (r: { title: string | null; type: string; amount: unknown }) =>
        r.type !== "STRETCH_GOAL" && (!r.title?.trim() || Number(r.amount) <= 0)
    );
    if (invalidRewards.length > 0) {
      const names = invalidRewards
        .map((r: { title: string | null; type: string }) => (r.title?.trim() ? `"${r.title.trim()}"` : `an untitled ${r.type === "ADDON" ? "add-on" : "reward tier"}`))
        .slice(0, 5)
        .join(", ");
      validationErrors.push(
        `Every reward tier and add-on needs a title and a price above $0. Check: ${names}${invalidRewards.length > 5 ? ` and ${invalidRewards.length - 5} more` : ""}`
      );
    }

    if (!project.contactEmail) {
      validationErrors.push("Contact email is required");
    }

    if (!project.creator.vanityUrl) {
      validationErrors.push("You must set your vanity URL on your profile before submitting a project");
    }

    // Check chargeback card. Accepts either the legacy per-project row
    // (CreatorChargebackCard) or the unified user-level row
    // (CreatorMarketplaceChargebackCard) so creators with one on
    // file aren't wrongly blocked with "card required".
    const hasChargebackCard = await projectHasChargebackCard(projectId, project.creatorId);
    if (!hasChargebackCard) {
      validationErrors.push("Chargeback protection card is required");
    }

    // If there are validation errors, return them
    if (validationErrors.length > 0) {
      return NextResponse.json(
        {
          error: "Project is not ready for submission",
          validationErrors,
        },
        { status: 400 }
      );
    }

    // AI-powered flag detection
    const flagsRaised: string[] = [];
    let aiConfidenceScore = 100;

    // Get creator project count for context
    const creatorProjectCount = await db.project.count({
      where: {
        creatorId: project.creatorId,
        status: { in: ["LIVE", "FUNDED", "APPROVED"] },
      },
    });

    // Define types for AI results
    type ModerationResult = {
      isApproved: boolean;
      riskLevel: "low" | "medium" | "high" | "critical";
      flags: string[];
      explanation: string;
      suggestedAction: "approve" | "review" | "reject";
      confidence: number;
    };

    type FraudAnalysisResult = {
      fraudScore: number;
      riskFactors: Array<{
        factor: string;
        severity: "low" | "medium" | "high";
        description: string;
      }>;
      recommendation: "approve" | "manual_review" | "reject";
      explanation: string;
    };

    // Run AI moderation and fraud detection in parallel
    let aiModerationResult: ModerationResult | null = null;
    let aiFraudResult: FraudAnalysisResult | null = null;

    // Get platform settings for AI feature toggles
    const platformSettings = await db.platformSettings.findUnique({
      where: { id: "default" },
      select: {
        aiAutoModeration: true,
        aiFraudDetection: true,
      },
    });

    try {
      const projectContent = {
        title: project.title,
        description: project.description,
        risks: project.risks,
        rewards: project.rewards.map((r: { title: string | null; description: string | null; amount: number }) => ({
          title: r.title || "",
          description: r.description || "",
          amount: r.amount,
        })),
        goalAmount: project.goalAmount,
        creatorName: project.creator.name || "Unknown",
        creatorEmail: project.creator.email || undefined,
        creatorProjectCount,
      };

      // Only run AI if API keys are configured (check database first, then env)
      const aiSettings = await db.platformSettings.findFirst({
        select: { anthropicApiKey: true },
      });
      if (aiSettings?.anthropicApiKey || process.env.ANTHROPIC_API_KEY) {
        const aiPromises: Promise<unknown>[] = [];

        // Run moderation if enabled (default to true if setting doesn't exist)
        if (platformSettings?.aiAutoModeration !== false) {
          aiPromises.push(moderateContent(projectContent));
        } else {
          aiPromises.push(Promise.resolve(null));
        }

        // Run fraud detection if enabled (default to true if setting doesn't exist)
        if (platformSettings?.aiFraudDetection !== false) {
          aiPromises.push(analyzeFraud(projectContent));
        } else {
          aiPromises.push(Promise.resolve(null));
        }

        [aiModerationResult, aiFraudResult] = await Promise.all(aiPromises) as [ModerationResult | null, FraudAnalysisResult | null];

        // Apply AI moderation flags
        if (aiModerationResult) {
          if (!aiModerationResult.isApproved) {
            flagsRaised.push("ai_moderation_failed");
          }
          if (aiModerationResult.riskLevel === "high" || aiModerationResult.riskLevel === "critical") {
            flagsRaised.push(`ai_risk_${aiModerationResult.riskLevel}`);
          }
          aiModerationResult.flags.forEach((flag) => {
            if (!flagsRaised.includes(flag)) {
              flagsRaised.push(flag);
            }
          });
        }

        // Apply AI fraud detection flags
        if (aiFraudResult) {
          if (aiFraudResult.fraudScore > 70) {
            flagsRaised.push("ai_high_fraud_risk");
            aiConfidenceScore = Math.max(0, 100 - aiFraudResult.fraudScore);
          } else if (aiFraudResult.fraudScore > 50) {
            flagsRaised.push("ai_medium_fraud_risk");
            aiConfidenceScore = Math.max(20, 100 - aiFraudResult.fraudScore);
          }
          aiFraudResult.riskFactors.forEach((rf) => {
            if (rf.severity === "high" && !flagsRaised.includes(rf.factor)) {
              flagsRaised.push(rf.factor);
            }
          });
        }
      }
    } catch (aiError) {
      projectsSubmitLogger.error({ err: String(aiError) }, "AI analysis failed, falling back to rule-based checks:");
      flagsRaised.push("ai_analysis_failed");
    }

    // Fallback rule-based checks (always run as backup)
    const descriptionLower = project.description.toLowerCase();
    const titleLower = project.title.toLowerCase();

    // Flag: First-time creator
    if (creatorProjectCount === 0) {
      if (!flagsRaised.includes("first_project")) {
        flagsRaised.push("first_project");
        aiConfidenceScore = Math.max(0, aiConfidenceScore - 5);
      }
    }

    // Flag: Unverified creator
    if (!project.creator.email) {
      if (!flagsRaised.includes("unverified_creator")) {
        flagsRaised.push("unverified_creator");
        aiConfidenceScore = Math.max(0, aiConfidenceScore - 15);
      }
    }

    // Flag: No video
    if (!project.videoUrl) {
      if (!flagsRaised.includes("no_video")) {
        flagsRaised.push("no_video");
        aiConfidenceScore = Math.max(0, aiConfidenceScore - 5);
      }
    }

    // Flag: High funding goal
    if (Number(project.goalAmount) > 100000 && !flagsRaised.includes("high_goal")) {
      flagsRaised.push("high_goal");
      aiConfidenceScore = Math.max(0, aiConfidenceScore - 5);
    }
    if (Number(project.goalAmount) > 500000 && !flagsRaised.includes("unrealistic_goal")) {
      flagsRaised.push("unrealistic_goal");
      aiConfidenceScore = Math.max(0, aiConfidenceScore - 15);
    }

    // Flag: Suspicious claims
    const suspiciousTerms = [
      "guaranteed",
      "risk-free",
      "100% return",
      "get rich",
      "money back guaranteed",
      "investment opportunity",
      "cryptocurrency",
      "bitcoin",
      "nft",
    ];
    const hasSuspiciousClaims = suspiciousTerms.some(
      (term) =>
        descriptionLower.includes(term) ||
        titleLower.includes(term) ||
        project.risks.toLowerCase().includes(term)
    );
    if (hasSuspiciousClaims && !flagsRaised.includes("suspicious_claims")) {
      flagsRaised.push("suspicious_claims");
      aiConfidenceScore = Math.max(0, aiConfidenceScore - 25);
    }

    // Flag: Very short campaign
    if (project.durationDays && project.durationDays < 10 && !flagsRaised.includes("short_campaign")) {
      flagsRaised.push("short_campaign");
      aiConfidenceScore = Math.max(0, aiConfidenceScore - 10);
    }

    // Flag: No risks mentioned
    if ((project.risks.toLowerCase().includes("no risk") || project.risks.length < 100) && !flagsRaised.includes("inadequate_risks")) {
      flagsRaised.push("inadequate_risks");
      aiConfidenceScore = Math.max(0, aiConfidenceScore - 10);
    }

    // Ensure score is between 0 and 100
    aiConfidenceScore = Math.max(0, Math.min(100, aiConfidenceScore));

    // CAS on status: DRAFT|APPROVED → SUBMITTED. Without this, two
    // concurrent submit calls (double-click, retry) would both pass
    // the TOCTOU status check above and create duplicate ProjectReview
    // rows for the same transition.
    const submitCas = await db.project.updateMany({
      where: {
        id: projectId,
        status: { in: ["DRAFT", "APPROVED"] },
        deletedAt: null,
      },
      data: { status: "SUBMITTED" },
    });

    if (submitCas.count === 0) {
      return NextResponse.json(
        { error: "Project status changed — please refresh and try again." },
        { status: 409 }
      );
    }

    const [updatedProject] = await Promise.all([
      db.project.findUnique({ where: { id: projectId } }),
      db.projectReview.create({
        data: {
          projectId,
          action: "SUBMITTED",
          previousStatus: project.status,
          newStatus: "SUBMITTED",
          flagsRaised,
          aiConfidenceScore,
        },
      }),
    ]);

    return NextResponse.json({
      success: true,
      project: updatedProject,
      review: {
        flagsRaised,
        aiConfidenceScore,
        message:
          flagsRaised.length > 0
            ? "Your project has been submitted but flagged for manual review."
            : "Your project has been submitted for review.",
      },
    });
  } catch (error) {
    projectsSubmitLogger.error({ err: formatError(error) }, "Error submitting project:");
    return NextResponse.json(
      { error: "Failed to submit project" },
      { status: 500 }
    );
  }
}
