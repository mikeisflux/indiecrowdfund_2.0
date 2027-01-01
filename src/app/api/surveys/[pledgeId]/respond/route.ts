import { NextRequest, NextResponse } from "next/server";
import { upchargeProcessorFor } from "@/lib/payments/processor-policy";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const surveysRespondLogger = logger.child({ module: "surveys-respond" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { z } from "zod";
import { normalizeShippingAddress } from "@/lib/fulfillment/shipping-address";

// Lenient address schema for progress saves (allows empty strings)
const addressSchemaPartial = z.object({
  name: z.string().max(100),
  line1: z.string().max(200),
  line2: z.string().max(200).optional().nullable(),
  city: z.string().max(100),
  state: z.string().max(100),
  postalCode: z.string().max(20),
  country: z.string().max(60),
  phone: z.string().max(30).optional().nullable(),
});

// Strict address schema for final submission
const addressSchemaStrict = z.object({
  name: z.string().min(1, "Name is required").max(100),
  line1: z.string().min(1, "Address is required").max(200),
  line2: z.string().max(200).optional().nullable(),
  city: z.string().min(1, "City is required").max(100),
  state: z.string().min(1, "State is required").max(100),
  postalCode: z.string().min(1, "Postal code is required").max(20),
  country: z.string().min(1, "Country is required").max(60),
  phone: z.string().max(30).optional().nullable(),
});

const responseValueSchema = z.union([z.string().max(10000), z.array(z.string().max(500)).max(50)]);

import { getIndiekitSettings } from "@/lib/indiekit-settings";
import { createNotification } from "@/lib/notifications/core";
import { itemQuantity, unitKey, unitLabel } from "@/lib/surveys/item-units";
import { buildModifierQuestions, forcedSelections, validateSelections } from "@/lib/fulfillment/modifiers";
import { autoAssignPledge, loadProjectRewardMap, writeAssignments } from "@/lib/fulfillment/modifiers-db";

const responseSchema = z.object({
  // Upgrade add-ons: modifierAddonId -> rewardId per copy (index = unit).
  // See @/lib/fulfillment/modifiers.
  modifierSelections: z
    .record(z.string().max(100), z.array(z.string().max(100).nullable()).max(100))
    .refine((r) => Object.keys(r).length <= 50, "Too many upgrade selections")
    .optional(),
  itemResponses: z.record(
    z.string().max(100),
    z.object({
      variants: z.record(z.string().max(100), z.string().max(500)).optional(),
      customAnswers: z.record(z.string().max(100), responseValueSchema).optional(),
    })
  ).refine(r => Object.keys(r).length <= 200, "Too many item responses").optional(),
  backerResponses: z.record(z.string().max(100), responseValueSchema)
    .refine(r => Object.keys(r).length <= 100, "Too many backer responses").optional(),
  shippingAddress: addressSchemaPartial.optional().nullable(),
  selectedAddons: z.record(z.string().max(100), z.number().int().min(0))
    .refine(r => Object.keys(r).length <= 50, "Too many addons").optional(),
  submit: z.boolean().default(false), // If true, mark as complete
});

// GET - Get survey for a pledge (backer view)
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;

    // Get pledge and verify ownership
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      include: {
        project: {
          select: { id: true, title: true, imageUrl: true, paymentProcessor: true, slug: true },
        },
        reward: {
          select: { id: true, title: true },
        },
        addons: {
          include: {
            addon: {
              select: { id: true, title: true },
            },
          },
        },
        modifierAssignments: {
          select: { id: true, rewardId: true, projectItemId: true, modifierAddonId: true, unitIndex: true, source: true },
        },
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    if (pledge.userId !== session.user.id) {
      surveysRespondLogger.warn(
        {
          pledgeId,
          sessionUserId: session.user.id,
          pledgeUserId: pledge.userId,
          projectId: pledge.projectId,
        },
        "Survey GET forbidden: session user does not own pledge"
      );
      return NextResponse.json(
        {
          error:
            "This survey is for a different account. Please log out and sign in with the email you used when you backed this project.",
        },
        { status: 403 }
      );
    }

    // Non-COMPLETED pledges (PENDING/FAILED/REFUNDED/CANCELLED/CHARGEBACK) are not backers.
    // Deny them access to the survey form so they can't submit responses either.
    if (pledge.status !== "COMPLETED") {
      surveysRespondLogger.warn(
        {
          pledgeId,
          pledgeStatus: pledge.status,
          userId: pledge.userId,
          projectId: pledge.projectId,
        },
        "Survey GET forbidden: pledge is not COMPLETED"
      );
      return NextResponse.json(
        { error: "This survey is only available to backers with a completed pledge." },
        { status: 403 }
      );
    }

    // Get survey for this project
    const survey = await db.survey.findUnique({
      where: { projectId: pledge.projectId },
      include: {
        itemQuestions: {
          include: {
            variants: { orderBy: { sortOrder: "asc" } },
            customQuestions: { orderBy: { sortOrder: "asc" } },
          },
          orderBy: { sortOrder: "asc" },
        },
        backerQuestions: {
          orderBy: { sortOrder: "asc" },
        },
      },
    });

    if (!survey) {
      return NextResponse.json({ error: "Survey not found" }, { status: 404 });
    }

    // Defensive dedupe: if a creator's old data has two SurveyItemVariant
    // rows with the same variantType on the same itemQuestion (e.g.,
    // two "Size" rows from a pre-fix duplicate), keep the first by
    // sortOrder. Without this the backer sees two identical "Size"
    // dropdowns, fills one, and submission fails with "Please select a
    // Size" because the unfilled duplicate is still empty.
    for (const itemQ of survey.itemQuestions) {
      const seen = new Set<string>();
      itemQ.variants = itemQ.variants.filter((v: { variantType: string }) => {
        const key = v.variantType.trim().toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    if (survey.status === "DRAFT") {
      return NextResponse.json(
        { error: "Survey has not been sent yet" },
        { status: 400 }
      );
    }

    // Get or create response. Use upsert so two concurrent GETs (e.g.
    // backer double-clicks the survey link or hits it from two tabs)
    // don't race past findUnique and then both hit P2002 on the unique
    // pledgeId. The previous find-then-create pattern leaked a 500 to
    // the second request even though there was nothing wrong to do.
    const response = await db.surveyResponse.upsert({
      where: { pledgeId },
      create: {
        surveyId: survey.id,
        pledgeId,
        isComplete: false,
      },
      update: {},
    });

    // Upgrade add-ons ("Upgrade to foil") are asked as a structured pick —
    // which of the backer's own items each copy applies to — not as a
    // free-text item question. Forced answers (only one possible target)
    // are written now so the backer just sees a confirmation.
    const rewardsById = await loadProjectRewardMap(pledge.projectId);
    await autoAssignPledge(pledge, rewardsById);
    const freshRows = await db.pledgeModifierAssignment.findMany({
      where: { pledgeId },
      select: { id: true, rewardId: true, projectItemId: true, modifierAddonId: true, unitIndex: true, source: true },
    });
    const modifierQuestions = buildModifierQuestions({ ...pledge, modifierAssignments: freshRows }, rewardsById);
    const isModifierReward = (rewardId: string) => !!rewardsById.get(rewardId)?.isModifier;

    // Filter item questions to only show those relevant to this backer's reward
    const relevantItemQuestions = survey.itemQuestions.filter(
      (iq: { rewardId: string }) => iq.rewardId === pledge.rewardId && !isModifierReward(iq.rewardId)
    );

    // Also include item questions for any addons. A modifier add-on's own
    // item question (the old "which cover?" open text) is superseded by
    // the structured pick above.
    const addonIds = pledge.addons.map((a: { addonId: string }) => a.addonId);
    const addonItemQuestions = survey.itemQuestions.filter(
      (iq: { rewardId: string }) => addonIds.includes(iq.rewardId) && !isModifierReward(iq.rewardId)
    );

    // Each item carries how many of it the backer holds (an add-on bought
    // x10 is asked its questions ten times, see @/lib/surveys/item-units)
    // and a picture: the creator's item image if they set one, otherwise the
    // reward/add-on image from the campaign, so the backer can see what
    // they are choosing options for.
    const relevantRewardIds = [...relevantItemQuestions, ...addonItemQuestions].map((iq: { rewardId: string }) => iq.rewardId);
    const rewardImages = relevantRewardIds.length
      ? await db.reward.findMany({ where: { id: { in: relevantRewardIds } }, select: { id: true, imageUrl: true } })
      : [];
    const imageByReward = new Map<string, string | null>(rewardImages.map((r: { id: string; imageUrl: string | null }) => [r.id, r.imageUrl]));
    const decorateItem = <T extends { rewardId: string; imageUrl: string | null }>(iq: T) => ({
      ...iq,
      imageUrl: iq.imageUrl || imageByReward.get(iq.rewardId) || null,
      quantity: itemQuantity(iq.rewardId, pledge),
    });

    // Filter backer questions based on targeting
    const relevantBackerQuestions = survey.backerQuestions.filter(
      (bq: { targetType: string; targetRewardIds: string[] }) => {
        if (bq.targetType === "ALL_BACKERS") return true;
        if (bq.targetType === "SPECIFIC_REWARDS") {
          return (
            bq.targetRewardIds.includes(pledge.rewardId) ||
            bq.targetRewardIds.some((id: string) => addonIds.includes(id))
          );
        }
        return false;
      }
    );

    // Determine if pledge requires physical shipping
    // A pledge needs shipping only if the main reward OR any of its addons require shipping.
    // pledge.rewardId is null for a "No Reward" pledge — guard it so findUnique
    // (which rejects a null id) doesn't 500 the survey, and treat a missing
    // reward as contributing no shipping requirement.
    const rewardWithShipping = pledge.rewardId
      ? await db.reward.findUnique({
          where: { id: pledge.rewardId },
          select: { shippingType: true },
        })
      : null;

    const addonRewards = addonIds.length > 0
      ? await db.reward.findMany({
          where: { id: { in: addonIds } },
          select: { shippingType: true },
        })
      : [];

    const requiresShipping =
      (!!pledge.rewardId && rewardWithShipping?.shippingType !== "NO_SHIPPING") ||
      addonRewards.some(a => a.shippingType !== "NO_SHIPPING");

    // Get available addons for this project that the backer can purchase
    const availableAddons = await db.reward.findMany({
      where: {
        projectId: pledge.projectId,
        type: "ADDON",
        isEnded: false,
      },
      select: {
        id: true,
        title: true,
        description: true,
        amount: true,
        quantityAvailable: true,
        quantityClaimed: true,
        imageUrl: true,
      },
      orderBy: [{ displayOrder: { sort: "asc", nulls: "last" } }, { amount: "asc" }],
    });

    // Filter out sold out addons and format for frontend
    const purchasableAddons = availableAddons
      .filter(addon => {
        if (addon.quantityAvailable === null) return true; // Unlimited
        return addon.quantityClaimed < addon.quantityAvailable;
      })
      .map(addon => ({
        id: addon.id,
        title: addon.title,
        description: addon.description,
        price: Number(addon.amount),
        imageUrl: addon.imageUrl,
        quantityAvailable: addon.quantityAvailable ? addon.quantityAvailable - addon.quantityClaimed : null,
        alreadyPurchased: addonIds.includes(addon.id),
      }));

    // Whether this backer may still change their shipping address on a
    // submitted survey: the creator's toggle (IndieKit Settings > Survey),
    // no lock in place, and the order hasn't shipped.
    const projectSettings = await getIndiekitSettings(pledge.projectId);
    const orderLocked = pledge.orderLockStatus === "LOCKED";
    const allowAddressChanges =
      projectSettings.survey.allowAddressChanges &&
      !survey.addressesLocked &&
      !response.addressLocked &&
      !orderLocked &&
      pledge.fulfillmentStatus !== "SHIPPED" &&
      pledge.fulfillmentStatus !== "DELIVERED";

    // A creator lock (orders or addresses) freezes what is already on file.
    // It never shuts out a backer who hasn't answered yet — their survey
    // still goes through, and locks itself the moment it's submitted.
    const lateSubmission =
      !response.isComplete &&
      (survey.status === "LOCKED" || survey.addressesLocked || response.addressLocked);

    return NextResponse.json({
      survey: {
        id: survey.id,
        introTitle: survey.introTitle,
        introMessage: survey.introMessage,
        collectAddresses: survey.collectAddresses,
        status: survey.status,
        addressesLocked: survey.addressesLocked,
        requiresShipping,
      },
      allowAddressChanges,
      lateSubmission,
      pledge: {
        id: pledge.id,
        projectId: pledge.projectId,
        projectTitle: pledge.project.title,
        projectImage: pledge.project.imageUrl,
        projectSlug: pledge.project.slug,
        // The processor the add-on payment step will use (routing policy),
        // not necessarily the one the order was placed on.
        paymentProcessor: await upchargeProcessorFor(pledge.project.paymentProcessor),
        rewardTitle: pledge.reward?.title || "No Reward",
        addons: pledge.addons.map((a: { addon: { id: string; title: string }; quantity: number }) => ({
          id: a.addon.id,
          title: a.addon.title,
          quantity: a.quantity,
        })),
      },
      itemQuestions: [...relevantItemQuestions, ...addonItemQuestions].map(decorateItem),
      modifierQuestions,
      backerQuestions: relevantBackerQuestions,
      availableAddons: purchasableAddons,
      response: {
        itemResponses: response.itemResponses,
        backerResponses: response.backerResponses,
        // A locked order's confirmed address is the address, full stop.
        // Always the survey's own shape. An Order-Locked backer's address
        // comes from the pledge, which checkout wrote as address1/zip and
        // Order Lock wrote as fullName/region — the survey page read
        // line1/postalCode from it, got blanks, and the backer could
        // neither submit ("invalid country") nor edit the locked address.
        shippingAddress:
          (orderLocked && pledge.shippingAddress
            ? normalizeShippingAddress(pledge.shippingAddress)
            : null) ??
          normalizeShippingAddress(response.shippingAddress) ??
          response.shippingAddress,
        isComplete: response.isComplete,
        addressLocked: response.addressLocked || orderLocked,
        selectedAddons: {},
      },
    });
  } catch (error) {
    surveysRespondLogger.error({ err: formatError(error) }, "Error fetching survey:");
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: `Failed to fetch survey: ${errorMessage}` },
      { status: 500 }
    );
  }
}

// POST - Submit/update survey response
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;

    // Get pledge and verify ownership
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      include: {
        addons: true,
      },
    });

    if (!pledge) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }

    if (pledge.userId !== session.user.id) {
      surveysRespondLogger.warn(
        {
          pledgeId,
          sessionUserId: session.user.id,
          pledgeUserId: pledge.userId,
          projectId: pledge.projectId,
        },
        "Survey POST forbidden: session user does not own pledge"
      );
      return NextResponse.json(
        {
          error:
            "This survey is for a different account. Please log out and sign in with the email you used when you backed this project.",
        },
        { status: 403 }
      );
    }

    // Order lock: the reward, add-ons and address are frozen, but the
    // survey (variants, questions) is still owed. Refusing the whole
    // submission here stranded every locked backer with "survey pending"
    // forever. The address freeze is enforced below instead.
    const orderLocked = pledge.orderLockStatus === "LOCKED";

    // Only backers with a fully COMPLETED pledge may submit survey responses.
    // PENDING/FAILED/REFUNDED/CANCELLED/CHARGEBACK pledges are not real backers
    // and must be blocked at the response endpoint.
    if (pledge.status !== "COMPLETED") {
      surveysRespondLogger.warn(
        {
          pledgeId,
          pledgeStatus: pledge.status,
          userId: pledge.userId,
          projectId: pledge.projectId,
        },
        "Survey POST forbidden: pledge is not COMPLETED"
      );
      return NextResponse.json(
        { error: "Survey submissions require a completed pledge." },
        { status: 403 }
      );
    }

    // Get survey
    const survey = await db.survey.findUnique({
      where: { projectId: pledge.projectId },
      include: {
        itemQuestions: {
          include: {
            variants: true,
            customQuestions: true,
          },
        },
        backerQuestions: true,
      },
    });

    if (!survey) {
      return NextResponse.json({ error: "Survey not found" }, { status: 404 });
    }

    // Same defensive dedupe as GET: if old creator data has two
    // SurveyItemVariant rows with the same variantType on one
    // itemQuestion, the duplicate would still fire "Please select
    // a Size" here because the backer's response only fills one
    // copy. GET dedupes for rendering but POST has its own load
    // -- without dedup here, the backer can fill what the UI shows
    // and still get blocked at submit.
    for (const itemQ of survey.itemQuestions) {
      const seen = new Set<string>();
      itemQ.variants = itemQ.variants.filter((v: { variantType: string }) => {
        const key = v.variantType.trim().toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    if (survey.status === "DRAFT") {
      return NextResponse.json(
        { error: "Survey has not been sent yet" },
        { status: 400 }
      );
    }

    // Get existing response with a select-for-update pattern to prevent concurrent submissions
    const existingResponse = await db.surveyResponse.findUnique({
      where: { pledgeId },
    });

    if (!existingResponse) {
      return NextResponse.json(
        { error: "Survey response not found" },
        { status: 404 }
      );
    }

    // Prevent resubmission of already completed surveys. A creator lock
    // makes this final rather than "contact the creator".
    if (existingResponse.isComplete) {
      return NextResponse.json(
        {
          error:
            survey.status === "LOCKED"
              ? "This survey has been locked by the creator and can no longer be edited."
              : "Survey has already been submitted. Contact the creator if you need to make changes.",
        },
        { status: 400 }
      );
    }

    // Creator locks (Lock Orders / Lock Addresses) only freeze answers
    // already on file. A backer who hasn't submitted is never shut out:
    // this response goes through and locks itself on submit (below), and
    // the creator is told it arrived late. Locking used to 400 here, which
    // stranded every straggler with no way to ever give an address.
    const lateSubmission =
      survey.status === "LOCKED" || survey.addressesLocked || existingResponse.addressLocked;

    const body = await req.json();
    const data = responseSchema.parse(body);

    // Upgrade picks. Every modifier in the pledge is checked on submit;
    // on a progress save only fully-chosen, valid ones are written.
    const rewardsById = await loadProjectRewardMap(pledge.projectId);
    const existingRows = await db.pledgeModifierAssignment.findMany({
      where: { pledgeId },
      select: { id: true, rewardId: true, projectItemId: true, modifierAddonId: true, unitIndex: true, source: true },
    });
    const modifierQuestions = buildModifierQuestions({ ...pledge, modifierAssignments: existingRows }, rewardsById);
    const isModifierReward = (rewardId: string) => !!rewardsById.get(rewardId)?.isModifier;
    const modifierWrites: { modifierAddonId: string; picks: string[]; source: "AUTO" | "SURVEY" }[] = [];
    for (const q of modifierQuestions) {
      if (q.auto) {
        modifierWrites.push({ modifierAddonId: q.modifierAddonId, picks: forcedSelections(q.targets, q.quantity)!, source: "AUTO" });
        continue;
      }
      const picks = data.modifierSelections?.[q.modifierAddonId] ?? q.selections;
      const problem = validateSelections(q, picks);
      if (problem) {
        if (data.submit) return NextResponse.json({ error: problem }, { status: 400 });
        continue;
      }
      modifierWrites.push({ modifierAddonId: q.modifierAddonId, picks: picks.slice(0, q.quantity) as string[], source: "SURVEY" });
    }

    // A locked order's address was confirmed at lock time and is final:
    // the survey keeps that address regardless of what the form sends.
    if (orderLocked && pledge.shippingAddress) {
      // The pledge's address may be in checkout shape (address1/zip) or
      // Order Lock shape (fullName/region); the survey validates and stores
      // the survey shape, so coalesce first or the locked address fails
      // its own validation with nothing the backer can do about it.
      data.shippingAddress =
        (normalizeShippingAddress(pledge.shippingAddress) as typeof data.shippingAddress) ??
        (pledge.shippingAddress as typeof data.shippingAddress);
    }

    // Validate required fields if submitting
    if (data.submit) {
      const addonIds = pledge.addons.map((a: { addonId: string }) => a.addonId);

      // Check required backer questions
      for (const question of survey.backerQuestions) {
        // Check if this question applies to this backer
        const applies =
          question.targetType === "ALL_BACKERS" ||
          (question.targetType === "SPECIFIC_REWARDS" &&
            (question.targetRewardIds.includes(pledge.rewardId) ||
              question.targetRewardIds.some((id: string) => addonIds.includes(id))));

        if (applies && question.isRequired) {
          const answer = data.backerResponses?.[question.id];
          if (!answer || (Array.isArray(answer) && answer.length === 0)) {
            return NextResponse.json(
              { error: `Required question "${question.question}" is not answered` },
              { status: 400 }
            );
          }
        }
      }

      // Check required item questions
      for (const itemQ of survey.itemQuestions) {
        // Check if this item applies to this backer. A modifier add-on's
        // legacy item question is replaced by the structured pick above.
        const applies =
          (itemQ.rewardId === pledge.rewardId ||
          addonIds.includes(itemQ.rewardId)) && !isModifierReward(itemQ.rewardId);

        if (applies) {
          // Check variants are selected. Accept either the variant.id
          // key (preferred, exact match) or the variantType key
          // (fallback). The fallback handles two cases:
          //   1. A creator re-saved the item-questions after this
          //      backer started filling the survey -- our save flow
          //      deletes + recreates SurveyItemVariant rows, so the
          //      backer's selections reference OLD variant.ids that
          //      no longer exist. variantType is stable across saves.
          //   2. Legacy / cross-device responses where the client
          //      keyed by variantType from a previous client build.
          // Without this fallback, backers see their picked size in
          // the UI but submission fails with "Please select a Size"
          // -- exact symptom reported by the creator.
          // One set of answers per unit held: an add-on bought x10 must
          // answer for all ten (unit 1 under the item id, then "#2".."#10").
          const quantity = itemQuantity(itemQ.rewardId, pledge);
          for (let unit = 0; unit < quantity; unit++) {
            const label = unitLabel(itemQ.itemName, unit, quantity);
            const unitResp = data.itemResponses?.[unitKey(itemQ.id, unit)];
            for (const variant of itemQ.variants) {
              const variants = unitResp?.variants;
              const selection =
                variants?.[variant.id] || variants?.[variant.variantType];
              if (!selection) {
                return NextResponse.json(
                  { error: `Please select a ${variant.variantType} for ${label}` },
                  { status: 400 }
                );
              }
            }

            // Check required custom questions
            for (const customQ of itemQ.customQuestions) {
              if (customQ.isRequired) {
                const answer = unitResp?.customAnswers?.[customQ.id];
                if (!answer || (Array.isArray(answer) && answer.length === 0)) {
                  return NextResponse.json(
                    { error: `Required question "${customQ.question}" for ${label} is not answered` },
                    { status: 400 }
                  );
                }
              }
            }
          }
        }
      }

      // Address is required for every pledge that ships, and that is not a
      // creator setting. survey.collectAddresses used to gate this block; a
      // survey saved with it off let a backer submit with no address at all,
      // and fulfillment fell back to whatever was captured at pledge time.
      // The block below still exempts digital-only pledges, which is the only
      // exemption that makes sense.
      {
        // Determine if this pledge requires shipping. Guard the null rewardId
        // ("No Reward" pledge) so findUnique doesn't 500 the survey.
        const rewardForShipping = pledge.rewardId
          ? await db.reward.findUnique({
              where: { id: pledge.rewardId },
              select: { shippingType: true },
            })
          : null;
        const addonRewardsForShipping = addonIds.length > 0
          ? await db.reward.findMany({
              where: { id: { in: addonIds } },
              select: { shippingType: true },
            })
          : [];
        const pledgeRequiresShipping =
          (!!pledge.rewardId && rewardForShipping?.shippingType !== "NO_SHIPPING") ||
          addonRewardsForShipping.some(a => a.shippingType !== "NO_SHIPPING");

        if (pledgeRequiresShipping) {
          const rawAddress = data.shippingAddress || existingResponse.shippingAddress;
          // Validate the canonical shape: "United States" becomes "US",
          // address1/zip become line1/postalCode. Keep the raw object only
          // when there is nothing recognisable to normalise.
          const addressToValidate = normalizeShippingAddress(rawAddress) ?? rawAddress;
          if (addressToValidate && data.shippingAddress) {
            data.shippingAddress = addressToValidate as typeof data.shippingAddress;
          }
          if (!addressToValidate) {
            return NextResponse.json(
              { error: "Shipping address is required" },
              { status: 400 }
            );
          }
          // Validate address with strict schema on submit
          const addressResult = addressSchemaStrict.safeParse(addressToValidate);
          if (!addressResult.success) {
            const errorMessage = addressResult.error.issues.map(i => i.message).join(', ');
            return NextResponse.json(
              { error: `Shipping address incomplete: ${errorMessage}` },
              { status: 400 }
            );
          }
        }
      }
    }

    // Note: Addon purchases are handled separately via the add-items payment flow
    // (POST /api/pledges/[pledgeId]/add-items → payment → confirm-add-items)
    // The survey page submits selectedAddons info so we can return it for the frontend payment step

    // Update response — when submitting, guard against concurrent double-submission
    // by requiring isComplete: false in the where clause (atomic check-and-set)
    let updatedResponse;
    if (data.submit) {
      const result = await db.surveyResponse.updateMany({
        where: { pledgeId, isComplete: false },
        data: {
          itemResponses: data.itemResponses || existingResponse.itemResponses,
          backerResponses: data.backerResponses || existingResponse.backerResponses,
          shippingAddress: data.shippingAddress !== undefined
            ? data.shippingAddress
            : existingResponse.shippingAddress,
          isComplete: true,
          completedAt: new Date(),
          // Auto-lock: submitted after the creator locked, so it is final
          // immediately, same as everyone who answered on time.
          ...(lateSubmission ? { addressLocked: true } : {}),
        },
      });
      if (result.count === 0) {
        return NextResponse.json(
          { error: "Survey has already been submitted. Contact the creator if you need to make changes." },
          { status: 400 }
        );
      }
      updatedResponse = await db.surveyResponse.findUnique({ where: { pledgeId } });
    } else {
      updatedResponse = await db.surveyResponse.update({
        where: { pledgeId },
        data: {
          itemResponses: data.itemResponses || existingResponse.itemResponses,
          backerResponses: data.backerResponses || existingResponse.backerResponses,
          shippingAddress: data.shippingAddress !== undefined
            ? data.shippingAddress
            : existingResponse.shippingAddress,
          isComplete: existingResponse.isComplete,
          completedAt: existingResponse.completedAt,
        },
      });
    }

    // Persist upgrade picks (after the response row, so a validation 400
    // above never leaves half-written assignments).
    for (const w of modifierWrites) {
      await writeAssignments({ pledgeId, modifierAddonId: w.modifierAddonId, picks: w.picks, source: w.source });
    }
    if (data.submit) {
      await db.pledge.updateMany({ where: { id: pledgeId }, data: { needsModifierAssignment: false } });
    }

    // Update pledge survey status
    if (data.submit) {
      await db.pledge.update({
        where: { id: pledgeId },
        data: {
          surveyCompleted: true,
          shippingAddress: data.shippingAddress || existingResponse.shippingAddress,
          surveyResponses: {
            itemResponses: data.itemResponses || existingResponse.itemResponses,
            backerResponses: data.backerResponses || existingResponse.backerResponses,
          },
        },
      });

      // Send survey completion confirmation email (creator toggle:
      // IndieKit Settings > Survey > "Send Confirmation Email") and,
      // separately, notify the creator when they asked to hear about
      // completions (Settings > Notifications > "Survey Completions").
      const completionSettings = await getIndiekitSettings(pledge.projectId);
      // A late submission is always surfaced, whatever the notification
      // toggle says: the creator may already have exported or pushed
      // orders and needs to know one more just arrived.
      if (completionSettings.notifications.surveyCompletions || lateSubmission) {
        const projectRow = await db.project.findFirst({
          where: { id: pledge.projectId },
          select: { creatorId: true, title: true },
        });
        if (projectRow) {
          const who = pledge.backerNumber ? `Backer #${pledge.backerNumber}` : "A backer";
          await createNotification({
            userId: projectRow.creatorId,
            type: "SURVEY_RESPONSE",
            title: lateSubmission ? "Late survey submitted (auto-locked)" : "Survey completed",
            message: lateSubmission
              ? `${who} submitted their survey for "${projectRow.title}" after you locked orders. It has been locked automatically — add them to your next export or push.`
              : `${who} completed their survey for "${projectRow.title}".`,
            actionUrl: `/dashboard/indiekit?project=${pledge.projectId}&tab=backers`,
            projectId: pledge.projectId,
          }).catch(() => {});
          if (lateSubmission) {
            await db.fulfillmentActivity
              .create({
                data: {
                  projectId: pledge.projectId,
                  pledgeId,
                  type: "SURVEY_LATE_SUBMISSION",
                  title: `${who} submitted their survey after orders were locked (auto-locked)`,
                },
              })
              .catch(() => {});
          }
        }
      }
      try {
        const pledgeWithDetails = await db.pledge.findFirst({
          where: { id: pledgeId , deletedAt: null },
          select: {
            user: { select: { email: true, name: true } },
            project: { select: { title: true, slug: true, creator: { select: { vanityUrl: true } } } },
            reward: { select: { title: true } },
          },
        });

        if (pledgeWithDetails?.user.email && completionSettings.survey.sendConfirmationEmail) {
          const { sendSurveyCompletionEmail } = await import("@/lib/email/email-templates-pledge");
          const projectUrlPath = pledgeWithDetails.project.creator.vanityUrl
            ? `/${pledgeWithDetails.project.creator.vanityUrl}/${pledgeWithDetails.project.slug}`
            : undefined;

          // Itemise the backer's answers into the email — this is their
          // receipt, and "just that it was completed" is not a receipt.
          // Labels come from the survey structure, values from the saved
          // response, matched by the same reward/addon relevance rule the
          // GET uses so answers for someone else's tier never leak in.
          type ItemResp = {
            variants?: Record<string, string>;
            customAnswers?: Record<string, string | string[]>;
          };
          const finalItems = (updatedResponse?.itemResponses ?? {}) as Record<string, ItemResp>;
          const finalBacker = (updatedResponse?.backerResponses ?? {}) as Record<string, string | string[]>;
          const emailAddonIds = pledge.addons.map((a: { addonId: string }) => a.addonId);
          const selections: { label: string; value: string }[] = [];

          for (const iq of survey.itemQuestions) {
            if (iq.rewardId !== pledge.rewardId && !emailAddonIds.includes(iq.rewardId)) continue;
            const quantity = itemQuantity(iq.rewardId, pledge);
            for (let unit = 0; unit < quantity; unit++) {
              const resp = finalItems[unitKey(iq.id, unit)];
              const name = unitLabel(iq.itemName, unit, quantity);
              for (const variant of iq.variants) {
                // Responses are dual-keyed by variant id and variantType (see
                // SurveyItemsStep); read id first, fall back to type.
                const val = resp?.variants?.[variant.id] ?? resp?.variants?.[variant.variantType];
                if (val) selections.push({ label: `${name} — ${variant.variantType}`, value: val });
              }
              for (const cq of iq.customQuestions) {
                const answer = resp?.customAnswers?.[cq.id];
                const value = Array.isArray(answer) ? answer.join(", ") : answer;
                if (value && value.trim()) selections.push({ label: `${name} — ${cq.question}`, value });
              }
            }
          }

          for (const w of modifierWrites) {
            const title = rewardsById.get(w.modifierAddonId)?.title || "Upgrade";
            const names = w.picks.map((id) => rewardsById.get(id)?.title || id);
            selections.push({ label: title, value: names.join(", ") });
          }

          for (const bq of survey.backerQuestions) {
            const answer = finalBacker[bq.id];
            const value = Array.isArray(answer) ? answer.join(", ") : answer;
            if (value && value.trim()) selections.push({ label: bq.question, value });
          }

          const addr = updatedResponse?.shippingAddress as
            | { line1?: string; city?: string; state?: string; postalCode?: string; country?: string }
            | null;
          if (addr?.line1) {
            selections.push({
              label: "Shipping to",
              value: [addr.line1, addr.city, addr.state, addr.postalCode, addr.country]
                .filter(Boolean)
                .join(", "),
            });
          }

          await sendSurveyCompletionEmail(
            pledgeWithDetails.user.email,
            pledgeWithDetails.user.name || "",
            pledgeWithDetails.project.title,
            pledgeWithDetails.reward?.title || null,
            pledgeWithDetails.project.slug,
            projectUrlPath,
            selections,
          );
        }
      } catch (emailError) {
        surveysRespondLogger.error({ err: String(emailError) }, "Failed to send survey completion email:");
        // Don't fail the survey submission if email fails
      }
    }

    return NextResponse.json({
      success: true,
      response: updatedResponse,
      message: data.submit ? "Survey submitted successfully!" : "Survey saved",
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      const errorMessage = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ');
      return NextResponse.json({ error: errorMessage }, { status: 400 });
    }
    surveysRespondLogger.error({ err: formatError(error) }, "Error submitting survey response:");
    return NextResponse.json(
      { error: "Failed to submit survey response" },
      { status: 500 }
    );
  }
}

// PATCH - update the shipping address on an already-submitted survey.
//
// Available while the creator's "Allow Address Changes" toggle (IndieKit
// Settings > Survey) is on, no address lock is in place, and the order
// hasn't shipped. Before this existed, a moved backer's only option was
// messaging the creator to edit it for them.
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    const pledge = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      select: {
        id: true,
        userId: true,
        projectId: true,
        fulfillmentStatus: true,
        orderLockStatus: true,
        surveyResponse: {
          select: { id: true, isComplete: true, addressLocked: true },
        },
      },
    });
    if (!pledge || pledge.userId !== session.user.id) {
      return NextResponse.json({ error: "Pledge not found" }, { status: 404 });
    }
    if (!pledge.surveyResponse?.isComplete) {
      return NextResponse.json(
        { error: "Submit your survey first — the address is part of it" },
        { status: 400 }
      );
    }

    const survey = await db.survey.findUnique({
      where: { projectId: pledge.projectId },
      select: { addressesLocked: true },
    });
    const settings = await getIndiekitSettings(pledge.projectId);
    if (
      !settings.survey.allowAddressChanges ||
      survey?.addressesLocked ||
      pledge.surveyResponse.addressLocked
    ) {
      return NextResponse.json(
        { error: "Address changes are locked for this campaign — contact the creator" },
        { status: 403 }
      );
    }
    if (pledge.fulfillmentStatus === "SHIPPED" || pledge.fulfillmentStatus === "DELIVERED") {
      return NextResponse.json(
        { error: "This order has already shipped — the address can no longer change" },
        { status: 400 }
      );
    }
    // Same freeze the survey POST enforces: once the creator locked orders
    // for print/label generation, the address is final.
    if (pledge.orderLockStatus === "LOCKED") {
      return NextResponse.json(
        { error: "Your order is locked and can no longer be changed." },
        { status: 403 }
      );
    }

    const body = await req.json();
    const address = addressSchemaPartial.parse(body.shippingAddress ?? {});
    if (!address.line1 || !address.city || !address.country || !address.postalCode) {
      return NextResponse.json(
        { error: "Address line 1, city, postal code, and country are required" },
        { status: 400 }
      );
    }

    await db.surveyResponse.update({
      where: { id: pledge.surveyResponse.id },
      data: { shippingAddress: address },
    });
    // Keep the pledge mirror in sync — exports and pushes read the survey
    // address first, but older tooling reads the pledge column.
    await db.pledge.update({
      where: { id: pledge.id },
      data: { shippingAddress: address },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: error.issues[0].message }, { status: 400 });
    }
    surveysRespondLogger.error({ err: formatError(error) }, "Survey address update failed");
    return NextResponse.json({ error: "Failed to update address" }, { status: 500 });
  }
}
