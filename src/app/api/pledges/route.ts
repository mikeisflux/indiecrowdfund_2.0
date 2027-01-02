import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getCustomerOrigin, withStoredOrigin } from "@/lib/payments/customer-origin";
import { z } from "zod";
import { dcCheckoutSurfaceFor } from "@/lib/payments/divinitycoin/checkout-surface";
import {
  commitDcPledge,
  createDcCheckoutSession,
  getDcSetupIntent,
  getDivinityCoinConfig,
  isHostedCheckoutEnabled,
  lookupDcPayment,
} from "@/lib/payments/divinitycoin";
import { isPoolSoldOut } from "@/lib/payments/rewards";
import { getProjectStats } from "@/lib/stats";
import { hasActiveCheckoutInvite, inviteBlockedReason } from "@/lib/pledges/checkout-invite";
import {
  formatUnlockAmount,
  isRewardLocked,
  unlockThreshold,
} from "@/lib/rewards/unlock";
import { createWhopPayment, WhopAlreadyPaidError } from "@/lib/payments/whop";
import { checkoutProcessorFor } from "@/lib/payments/processor-policy";
import { isEmailVerificationRequired } from "@/lib/email";
import { cookies } from "next/headers";
import { logger } from "@/lib/logger";
import { withCorrelation } from "@/lib/correlation";
import { metrics } from "@/lib/metrics";
import { APP_URL } from "@/lib/notifications/types";

const pledgeLogger = logger.child({ module: "pledges" });

// Cookie name for campaign attribution (must match click tracking)
const CAMPAIGN_COOKIE_NAME = "ec_source";

// Addon with quantity schema
const addonWithQuantitySchema = z.object({
  id: z.string(),
  quantity: z.number().int().positive(),
});

const createPledgeSchema = z.object({
  projectId: z.string(),
  rewardId: z.string().nullable().optional(), // Optional for "pledge without reward"
  // Support both array of IDs (legacy) and array of objects with quantities
  addonIds: z.array(z.string()).max(50).default([]),
  addons: z.array(addonWithQuantitySchema).max(50).optional(), // New format with quantities
  amount: z.number().positive(),
  shippingAmount: z.number().min(0).optional(), // Shipping cost
  shippingCountry: z.string().optional(), // Country code for shipping
  shippingAddress: z.object({
    name: z.string().max(100),
    address1: z.string().max(200),
    address2: z.string().max(200).optional(),
    city: z.string().max(100),
    state: z.string().max(100),
    zip: z.string().max(20),
    country: z.string().max(10),
    phone: z.string().max(30).optional(),
  }).optional(),
  // DivinityCoin hosted checkout surface the browser wants. The client
  // decides (it can see iPadOS touch screens; the server only sees the
  // User-Agent); the server falls back to the header when it's absent.
  // See @/lib/payments/divinitycoin/checkout-surface.
  dcCheckoutSurface: z.enum(["embed", "redirect"]).optional(),
});

export async function POST(req: NextRequest) {
  return withCorrelation(req, async (correlationId) => {
    const startTime = Date.now();
    try {
      const session = await auth();
      if (!session?.user?.id) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }

      // Check if email verification is required before pledging
      const verificationRequired = await isEmailVerificationRequired();
      if (verificationRequired) {
        const user = await db.user.findFirst({
          where: { id: session.user.id, deletedAt: null },
          select: { emailVerified: true },
        });

        if (!user?.emailVerified) {
          return NextResponse.json(
            { error: "Please verify your email address before pledging. Check your inbox for a verification link." },
            { status: 403 }
          );
        }
      }

      const body = await req.json();
      const data = createPledgeSchema.parse(body);

      // Get project to determine payment processor. creator.vanityUrl
      // is loaded eagerly so the DC hosted-checkout branch can build
      // a self-routing returnUrl back to the pledge page without an
      // extra query.
      const project = await db.project.findFirst({
        where: { id: data.projectId, deletedAt: null },
        include: { creator: { select: { vanityUrl: true } } },
      });

      if (!project) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }

      // Pre-order store: with the creator's toggle on, an ended campaign
      // keeps accepting orders — but only when the charge can actually
      // settle. KIA charges immediately; an AoN campaign must be funded
      // (a pre-order on an unfunded AoN would park a saved card that the
      // fail-campaign cron then never collects). FAILED/CANCELLED never
      // take pre-orders.
      const campaignEnded = !!(project.endDate && new Date(project.endDate) < new Date());
      // Live total, not the denormalized Project.currentAmount (which this
      // file itself notes "lags"): the campaign page computes
      // acceptingPreOrders from live stats, so gating on the stale column
      // let the page say "Pre-order now" while checkout refused.
      const liveRaised = (await getProjectStats(project.id)).currentAmount;
      const canSettlePreOrder =
        project.campaignType === "KEEP_IT_ALL" ||
        project.status === "FUNDED" ||
        liveRaised >= Number(project.goalAmount);
      const acceptingPreOrders =
        project.preOrdersEnabled &&
        canSettlePreOrder &&
        (project.status === "LIVE" || project.status === "FUNDED");

      // Checkout invite: the creator asked this one person, whose earlier
      // checkout failed, to try again (IndieKit → failed checkouts). While
      // the invite is active they may order on a closed campaign, under the
      // same "the charge can settle" rule as a pre-order. Only looked up
      // when the ordinary rules would refuse, so normal pledges pay nothing.
      const closedToPublic =
        (project.status !== "LIVE" && !(project.status === "FUNDED" && acceptingPreOrders)) ||
        (campaignEnded && !acceptingPreOrders);
      const invitedCheckout =
        closedToPublic &&
        inviteBlockedReason(project, liveRaised) === null &&
        (await hasActiveCheckoutInvite(session.user.id, project.id));
      const acceptingOrders = acceptingPreOrders || invitedCheckout;

      if (project.status !== "LIVE" && !(project.status === "FUNDED" && acceptingOrders)) {
        return NextResponse.json(
          { error: "Project is not accepting pledges" },
          { status: 400 }
        );
      }

      // Check if project has ended
      if (campaignEnded && !acceptingOrders) {
        return NextResponse.json(
          { error: "This campaign has ended and is no longer accepting pledges" },
          { status: 400 }
        );
      }

      // Validate reward exists and belongs to project (without quantity check - that happens atomically later)
      let reward = null;
      if (data.rewardId && data.rewardId !== "no-reward") {
        reward = await db.reward.findUnique({
          where: { id: data.rewardId, isEnded: false },
        });

        if (!reward || reward.projectId !== data.projectId) {
          return NextResponse.json({ error: "Invalid reward" }, { status: 400 });
        }

        // Quick pre-check for sold out (actual atomic check happens during
        // pledge creation). Counts the whole shared-stock pool, so a tier
        // linked to an add-on reports sold out once their combined claims
        // reach the limit.
        if (await isPoolSoldOut(reward.id)) {
          return NextResponse.json({ error: "Reward sold out" }, { status: 400 });
        }
      }

      // Goal lock. A locked reward is visible on the campaign page, so its id
      // is trivially guessable — the button being disabled in the UI is not a
      // control. Resolved once here and reused for the add-ons below.
      //
      // Measured against live stats rather than Project.currentAmount: that
      // column is denormalized and lags, and a backer who watches the total
      // pass the threshold and still gets refused has hit what reads as a bug.
      let raisedAmount: number | null = null;
      const campaignRaised = async (): Promise<number> => {
        if (raisedAmount === null) {
          const stats = await getProjectStats(data.projectId, {
            status: project.status,
            goalAmount: project.goalAmount,
          });
          raisedAmount = stats.currentAmount;
        }
        return raisedAmount;
      };

      if (reward && unlockThreshold(reward.unlockAtAmount) !== null) {
        if (isRewardLocked(reward.unlockAtAmount, await campaignRaised())) {
          return NextResponse.json(
            {
              error: `This reward unlocks at ${formatUnlockAmount(reward.unlockAtAmount)} raised. The campaign isn't there yet.`,
            },
            { status: 400 }
          );
        }
      }

      // Use the new addons format if provided, otherwise convert legacy addonIds
      const addonsWithQuantity = data.addons || data.addonIds.map(id => ({ id, quantity: 1 }));

      // Validate all addons belong to this project and are of type ADDON (prevents cross-project abuse)
      // Also pull shippingType for the address-required gate below.
      const addonShippingTypes: string[] = [];
      if (addonsWithQuantity.length > 0) {
        const addonIdList = addonsWithQuantity.map((a: { id: string }) => a.id);
        const addonRows = await db.reward.findMany({
          where: { id: { in: addonIdList }, projectId: data.projectId, type: "ADDON", isEnded: false },
          select: { id: true, shippingType: true, unlockAtAmount: true, title: true },
        });
        if (addonRows.length !== addonIdList.length) {
          return NextResponse.json({ error: "One or more invalid addons" }, { status: 400 });
        }
        const lockedAddon = addonRows.find(
          (row) => unlockThreshold(row.unlockAtAmount) !== null
        );
        if (lockedAddon) {
          const raised = await campaignRaised();
          const stillLocked = addonRows.find((row) =>
            isRewardLocked(row.unlockAtAmount, raised)
          );
          if (stillLocked) {
            return NextResponse.json(
              {
                error: `"${stillLocked.title}" unlocks at ${formatUnlockAmount(stillLocked.unlockAtAmount)} raised. The campaign isn't there yet.`,
              },
              { status: 400 }
            );
          }
        }
        for (const row of addonRows) addonShippingTypes.push(row.shippingType);
      }

      // Digital-reward gate: a digital main reward (shippingType NO_SHIPPING)
      // may only be paired with digital add-ons. A physical reward can take
      // any add-on. Enforced server-side so a crafted request can't attach a
      // physical add-on to a digital pledge. (No restriction when there's no
      // reward — a custom/bonus pledge.)
      if (reward && reward.shippingType === "NO_SHIPPING" && addonShippingTypes.some((t) => t !== "NO_SHIPPING")) {
        return NextResponse.json(
          { error: "Physical add-ons can't be added to a digital reward. Only digital add-ons are available for this tier." },
          { status: 400 }
        );
      }

      // Address-required gate. If anything in this cart ships, the
      // backer must have a saved address. Shipping cost is calculated
      // against the saved profile address. We auto-attach the user's
      // default address to the pledge when they have one — clients
      // don't need to re-send it.
      const cartHasShipping =
        (reward && reward.shippingType !== "NO_SHIPPING") ||
        addonShippingTypes.some((t) => t !== "NO_SHIPPING");
      let resolvedShippingAddress: typeof data.shippingAddress = data.shippingAddress;
      if (cartHasShipping && !resolvedShippingAddress) {
        const savedAddr = await db.userAddress.findFirst({
          where: { userId: session.user.id },
          orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
        });
        if (!savedAddr) {
          return NextResponse.json(
            {
              error:
                "Please add a shipping address to your profile before pledging. Go to Dashboard → Backer → Addresses.",
            },
            { status: 400 }
          );
        }
        resolvedShippingAddress = {
          name: savedAddr.fullName,
          address1: savedAddr.line1,
          address2: savedAddr.line2 ?? undefined,
          city: savedAddr.city,
          state: savedAddr.state,
          zip: savedAddr.postalCode,
          country: savedAddr.country,
          phone: savedAddr.phone ?? undefined,
        };
      }

      // Server-side amount validation: prevent underselling (user cannot submit less than reward+addon prices)
      {
        const rewardMin = reward ? Number(reward.amount) : 0;
        let addonsMin = 0;
        if (addonsWithQuantity.length > 0) {
          const addonIdList = addonsWithQuantity.map((a: { id: string }) => a.id);
          const addonPrices = await db.reward.findMany({
            where: { id: { in: addonIdList } },
            select: { id: true, amount: true },
          });
          const addonPriceMap = new Map(addonPrices.map(a => [a.id, Number(a.amount)]));
          addonsMin = addonsWithQuantity.reduce((sum: number, addon: { id: string; quantity: number }) => {
            return sum + (addonPriceMap.get(addon.id) || 0) * addon.quantity;
          }, 0);
        }
        const expectedMinimum = rewardMin + addonsMin;
        // Allow a 1-cent tolerance for floating-point rounding from client
        if (expectedMinimum > 0 && data.amount < expectedMinimum - 0.01) {
          return NextResponse.json(
            { error: `Pledge amount must be at least $${expectedMinimum.toFixed(2)}` },
            { status: 400 }
          );
        }
      }

      // Clean up stale abandoned carts for this project (older than 1 hour, no payment evidence)
      // This runs in the background and doesn't block pledge creation
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
      cleanupAbandonedCarts(data.projectId, oneHourAgo).catch((err) => {
        pledgeLogger.warn({ err: err instanceof Error ? err.message : String(err) }, "Background abandoned cart cleanup failed");
      });

      // Check for campaign attribution cookie
      let sourceCampaignId: string | undefined;
      try {
        const cookieStore = await cookies();
        const attributionCookie = cookieStore.get(CAMPAIGN_COOKIE_NAME);
        if (attributionCookie?.value) {
          const attributionData = JSON.parse(
            Buffer.from(attributionCookie.value, "base64").toString("utf-8")
          );
          sourceCampaignId = attributionData.campaignId;
          pledgeLogger.info({ correlationId, campaignId: sourceCampaignId }, "Pledge attribution from campaign");
        }
      } catch (e) {
        // Cookie parsing failed, continue without attribution
        pledgeLogger.warn({ correlationId, err: e instanceof Error ? e.message : String(e) }, "Failed to parse campaign attribution cookie");
      }

      // Drop stale campaign attribution before it FK-violates pledge.create.
      // Email campaigns get deleted / hard-cleaned, but the `ec_source`
      // cookie sits in backers' browsers for a year. When the cookie
      // references a campaign that no longer exists, pledge.create fails
      // on Pledge.sourceCampaignId_fkey and the whole checkout 500s — for
      // an analytics-only field. Verify-then-stamp keeps the attribution
      // when valid and silently drops it when not.
      if (sourceCampaignId) {
        const campaignExists = await db.emailCampaign.findFirst({
          where: { id: sourceCampaignId },
          select: { id: true },
        });
        if (!campaignExists) {
          pledgeLogger.warn(
            { correlationId, campaignId: sourceCampaignId },
            "Campaign attribution cookie references a missing campaign; ignoring"
          );
          sourceCampaignId = undefined;
        }
      }

      // Which processor takes this payment. Not simply the campaign's own:
      // see processor-policy.ts (a Divinity Payments campaign checks out
      // through Whop while the platform routing switch is on).
      const checkoutProcessor = await checkoutProcessorFor(project, liveRaised);

      // Check payment processor and route accordingly
      if (checkoutProcessor === "DIVINITYCOIN") {
        // Check for existing COMPLETED pledge (user already backed this project)
        // Any processor: with payment routing a campaign's pledges can sit
        // on more than one, and a backer who paid through Whop has backed
        // this project just the same.
        const completedPledge = await db.pledge.findFirst({
          where: {
            userId: session.user.id,
            deletedAt: null,
            projectId: data.projectId,
            status: "COMPLETED",
          },
        });

        if (completedPledge) {
          return NextResponse.json(
            { error: "You have already backed this project" },
            { status: 400 }
          );
        }

        // A pledge with a card saved at Whop (taken while payments were
        // routed there) is a pledge too, even though it is still PENDING.
        const whopSavedPledge = await db.pledge.findFirst({
          where: {
            userId: session.user.id,
            deletedAt: null,
            projectId: data.projectId,
            status: "PENDING",
            paymentProcessor: "WHOP",
            OR: [{ confirmationEmailSent: true }, { NOT: { whopPaymentMethodId: null } }],
          },
          select: { id: true },
        });
        if (whopSavedPledge) {
          return NextResponse.json(
            { error: "You have already backed this project. Your card is saved and will be charged if the campaign reaches its goal." },
            { status: 400 }
          );
        }

        // Existing PENDING DC pledges for this user/project, newest first.
        const pendingPledges = await db.pledge.findMany({
          where: {
            userId: session.user.id,
            deletedAt: null,
            projectId: data.projectId,
            paymentProcessor: "DIVINITYCOIN",
            status: "PENDING",
          },
          select: {
            id: true,
            confirmationEmailSent: true,
            divinityCoinPaymentMethodId: true,
            // Processor payment references. Their presence means a charge or
            // authorization exists at DivinityCoin for this pledge.
            divinityCoinPaymentId: true,
            divinityCoinSetupIntentId: true,
            stripePaymentIntentId: true,
          },
          orderBy: { createdAt: "desc" },
        });

        // A PENDING pledge that's been committed (counted toward the
        // goal) or already has a saved card on file is NOT an abandoned
        // cart. Hard-deleting it — as this branch used to — strands the
        // saved card at DivinityCoin and leaves project.currentAmount
        // over-counted, which is how an AoN campaign ends up showing
        // $0 / 0 backers despite real pledges. The backer has
        // effectively already pledged; treat it like a completed one.
        //
        // Evidence comes in two strengths. A saved card on file or a sent
        // confirmation email is local proof the backer finished checkout —
        // block a second pledge outright, no API call needed.
        const locallyCommitted = pendingPledges.find(
          p =>
            p.confirmationEmailSent ||
            p.divinityCoinPaymentMethodId ||
            p.stripePaymentIntentId
        );
        if (locallyCommitted) {
          return NextResponse.json(
            { error: "You have already backed this project" },
            { status: 400 }
          );
        }

        // An intent id alone (divinityCoinPaymentId / divinityCoinSetupIntentId)
        // is NOT proof of payment: both are stamped on the pledge the moment
        // checkout OPENS, before the backer has typed a card number. Treating
        // them as "already backed" — as this branch used to — permanently
        // locked out anyone who abandoned at the card form: every retry got
        // 400 "You have already backed this project" off their own abandoned
        // cart, and cleanupAbandonedCarts never removes rows with a payment
        // id, so the block never expired.
        //
        // But an intent id also can't be *ignored*: on an all-or-nothing
        // campaign the charge lands at pledge time while the pledge stays
        // PENDING until the project funds, and a backer who returned after a
        // lost success-callback was once charged twice (two succeeded $40
        // charges, seven minutes apart, same card). So ask DivinityCoin what
        // actually happened. A verified charge or saved card blocks (and the
        // recovered pm_... is persisted so the success cron can charge it);
        // a verified nothing means abandoned cart — clear the stale intent
        // ids and fall through to the normal cart-reuse path. If DC can't
        // answer, fail toward blocking: a stuck backer can retry later, a
        // double charge can't be untaken.
        for (const p of pendingPledges) {
          if (!p.divinityCoinPaymentId && !p.divinityCoinSetupIntentId) continue;

          if (p.divinityCoinPaymentId) {
            const lookup = await lookupDcPayment(p.id);
            if (!lookup.success || lookup.hasSuccessfulCharge) {
              pledgeLogger.info(
                { correlationId, pledgeId: p.id, verified: lookup.success },
                lookup.success
                  ? "Existing PENDING pledge has a real charge at DC; blocking duplicate"
                  : "Could not verify PENDING pledge charge state at DC; blocking to be safe"
              );
              return NextResponse.json(
                { error: "You have already backed this project" },
                { status: 400 }
              );
            }
          } else if (p.divinityCoinSetupIntentId) {
            const si = await getDcSetupIntent(p.divinityCoinSetupIntentId);
            if (!si.success) {
              return NextResponse.json(
                { error: "You have already backed this project" },
                { status: 400 }
              );
            }
            if (si.status === "succeeded") {
              // Card really was saved; the browser callback that should have
              // persisted the pm_... never landed. COMMIT the pledge (not
              // just stamp the pm): commitDcPledge runs the full lost-
              // callback bookkeeping — counters, reward slots, backer
              // number, confirmation email — and its confirmationEmailSent
              // CAS also shields the pledge from every cart cleanup. Then
              // block the duplicate.
              if (si.paymentMethodId) {
                const commit = await commitDcPledge({
                  pledgeId: p.id,
                  paymentMethodId: si.paymentMethodId,
                  setupIntentId: p.divinityCoinSetupIntentId ?? undefined,
                  source: "duplicate-check-recovery",
                });
                pledgeLogger.info(
                  { correlationId, pledgeId: p.id, committed: commit.ok },
                  "SetupIntent succeeded at DC for PENDING pledge; committed recovered pledge and blocking duplicate"
                );
              } else {
                pledgeLogger.warn(
                  { correlationId, pledgeId: p.id },
                  "SetupIntent succeeded at DC but returned no paymentMethodId; blocking duplicate without commit"
                );
              }
              return NextResponse.json(
                { error: "You have already backed this project" },
                { status: 400 }
              );
            }
          }

          // Verified abandoned: no charge, no saved card. Clear the stale
          // intent ids (in the DB and on the in-memory row, so the reuse /
          // stale-delete logic below treats it as a plain empty cart).
          pledgeLogger.info(
            { correlationId, pledgeId: p.id },
            "DC confirmed no charge/card for intent-stamped PENDING pledge; reclaiming abandoned cart"
          );
          await db.pledge.updateMany({
            where: { id: p.id, deletedAt: null },
            data: { divinityCoinPaymentId: null, divinityCoinSetupIntentId: null },
          });
          p.divinityCoinPaymentId = null;
          p.divinityCoinSetupIntentId = null;
        }

        // The rest are genuinely abandoned carts (no card, not counted).
        // Reuse the newest one in place so the pledge id we hand back
        // stays stable across checkout retries; hard-delete older dupes.
        let reusablePledgeId: string | null = null;
        if (pendingPledges.length > 0) {
          reusablePledgeId = pendingPledges[0].id;
          // Defensive: the guard above should already have returned, but never
          // hard-delete a pledge holding a processor payment reference —
          // that strands a real charge with no record on our side.
          const staleIds = pendingPledges
            .slice(1)
            .filter(
              p =>
                !p.divinityCoinPaymentId &&
                !p.divinityCoinSetupIntentId &&
                !p.stripePaymentIntentId &&
                !p.divinityCoinPaymentMethodId
            )
            .map(p => p.id);
          if (staleIds.length > 0) {
            pledgeLogger.info({ correlationId, staleIds }, "Cleaning up duplicate PENDING DivinityCoin pledges");
            await db.pledgeAddon.deleteMany({ where: { pledgeId: { in: staleIds } } });
            await db.pledge.deleteMany({ where: { id: { in: staleIds } } });
          }
          // The reused cart's old addons may no longer match — clear
          // them; the new set is created below.
          await db.pledgeAddon.deleteMany({ where: { pledgeId: reusablePledgeId } });
        }

        // Calculate reward amount - ensure it's a valid number
        const rewardAmountValue = reward ? Number(reward.amount) : 0;
        const rewardAmount = isNaN(rewardAmountValue) ? 0 : rewardAmountValue;

        // Calculate addons amount
        const addonIds = addonsWithQuantity.map(a => a.id);
        const addonRecords = addonIds.length > 0 ? await db.reward.findMany({
          where: { id: { in: addonIds } },
          select: { id: true, amount: true },
        }) : [];
        const addonAmountMap = new Map(addonRecords.map(a => [a.id, Number(a.amount)]));
        const addonsAmountValue = addonsWithQuantity.reduce((sum, addon) => {
          return sum + (addonAmountMap.get(addon.id) || 0) * addon.quantity;
        }, 0);
        const addonsAmount = isNaN(addonsAmountValue) ? 0 : addonsAmountValue;

        const shippingAmount = data.shippingAmount || 0;

        pledgeLogger.info({
          correlationId,
          userId: session.user.id,
          projectId: data.projectId,
          rewardId: data.rewardId,
          amount: data.amount,
          rewardAmount,
          addonsAmount,
          shippingAmount,
          shippingCountry: data.shippingCountry,
        }, "Creating new DivinityCoin pledge");

        // AoN saved-card mode: when the campaign is All-or-Nothing AND
        // the goal hasn't been met yet, we save the card via DC's
        // /create-setup-intent and defer the actual charge to the
        // process-funded-campaigns cron. KIA campaigns and AoN campaigns
        // already at goal still charge immediately via /create-payment-intent.
        const isKeepItAll = project.campaignType === "KEEP_IT_ALL";
        const isAlreadyFunded = liveRaised >= Number(project.goalAmount);
        const useSavedCardFlow = !isKeepItAll && !isAlreadyFunded;

        // Shared field set for create (fresh cart) and update (reused
        // abandoned cart). chargedImmediately reflects whether this
        // pledge will charge at confirm time (KIA / already-funded AoN)
        // or wait for the success cron (AoN saved-card flow).
        const pledgeData = {
          rewardId: data.rewardId && data.rewardId !== "no-reward" ? data.rewardId : null,
          amount: data.amount,
          rewardAmount,
          addonsAmount,
          shippingAmount,
          status: "PENDING" as const,
          paymentProcessor: "DIVINITYCOIN" as const,
          chargedImmediately: !useSavedCardFlow,
          shippingAddress: resolvedShippingAddress
            ? (resolvedShippingAddress as unknown as Record<string, unknown>)
            : undefined,
          ...(sourceCampaignId ? { sourceCampaignId } : {}),
          // Remember where the backer checked out. Off-session charges
          // (funded-campaign cron) have no browser, so this is what gets
          // sent to DC as the customer origin for dispute evidence.
          metadata: withStoredOrigin(undefined, getCustomerOrigin(req), "checkout"),
        };

        const pledge = reusablePledgeId
          ? await db.pledge.update({
              where: { id: reusablePledgeId },
              data: {
                ...pledgeData,
                // Drop any intent ids from the prior attempt; fresh ones
                // are set after the DC API call below.
                divinityCoinSetupIntentId: null,
                divinityCoinPaymentId: null,
              },
            })
          : await db.pledge.create({
              data: {
                userId: session.user.id,
                projectId: data.projectId,
                ...pledgeData,
              },
            });

        if (addonsWithQuantity.length > 0) {
          await db.pledgeAddon.createMany({
            data: addonsWithQuantity.map(addon => ({
              pledgeId: pledge.id,
              addonId: addon.id,
              quantity: addon.quantity,
              amount: (addonAmountMap.get(addon.id) || 0) * addon.quantity,
            })),
          });
        }

        try {
          const dcConfig = await getDivinityCoinConfig();
          const userRecord = await db.user.findFirst({
            where: { id: session.user.id, deletedAt: null },
            select: { email: true, name: true },
          });

          // Phase 2: white-label hosted checkout. When the
          // DIVINITYCOIN_HOSTED_CHECKOUT env flag is on, route through
          // DC's hosted card-capture page instead of inline Stripe
          // Elements. SETUP mode for AoN-unfunded (no charge yet,
          // save card for charge-on-success cron); PAYMENT mode for
          // KIA / already-funded AoN (immediate charge). User is
          // redirected to divinitycoin.com, completes the card on
          // DC's branded page, then returns to ?session_id=... on the
          // pledge page where the existing success-redirect effect
          // dispatches /confirm-dc-checkout.
          //
          // The pledge row already exists at this point (PENDING +
          // chargedImmediately set above), so the session create
          // simply attaches a cs_... that the return + webhook paths
          // use to look it up.
          if (isHostedCheckoutEnabled()) {
            const vanity = project.creator?.vanityUrl;
            // Pledge page lives at /projects/[vanityname]/[slug]/pledge.
            // Fall back to the project's id-keyed pledge URL pattern if
            // for some reason the creator has no vanity URL — every
            // creator that can have a LIVE project has one in practice,
            // but we don't crash if not.
            const pledgePageBase = vanity
              ? `${APP_URL}/projects/${vanity}/${project.slug}/pledge`
              : `${APP_URL}/projects/${project.id}/pledge`;
            // success=true + pledgeId so the existing
            // handleSuccessRedirect effect in usePledge.ts picks this
            // up and POSTs /confirm-dc-checkout when it sees the
            // DC-appended session_id query param.
            const returnUrl = `${pledgePageBase}?success=true&pledgeId=${pledge.id}`;
            const partnerLogoUrl = process.env.NEXT_PUBLIC_BRAND_LOGO_URL;

            const sessionMode = useSavedCardFlow ? "setup" : "payment";
            const amountCents = Math.round(data.amount * 100);
            // Mobile WebKit and in-app browsers go to DC's page top-level
            // and are sent back to returnUrl; everything else embeds the
            // page in an iframe. The surface decides disableAutoRedirect:
            // the iframe must NOT be navigated away (our React handler
            // owns the transition), the redirect flow MUST be.
            const checkoutSurface =
              data.dcCheckoutSurface ?? dcCheckoutSurfaceFor(req.headers.get("user-agent"));
            const sessionInput = {
              mode: sessionMode as "setup" | "payment",
              platformUserId: pledge.userId,
              email: userRecord?.email || "",
              returnUrl,
              cancelUrl: pledgePageBase, // back to the pledge page (no success flag)
              partnerLogoUrl: partnerLogoUrl || undefined,
              description: `Pledge to ${project.title}`,
              // Iframe embed wants DC to skip the default top-nav so
              // our React handler in DCHostedCheckoutFrame stays in
              // control. The "complete" postMessage still fires and
              // we transition the wizard inline.
              disableAutoRedirect: checkoutSurface === "embed",
              ...(useSavedCardFlow
                ? {}
                : {
                    amount: amountCents,
                    currency: "usd",
                    pledgeId: pledge.id,
                    projectId: data.projectId,
                  }),
            };

            // One session per CART: a remount or a plain retry gets the
            // same session back instead of a new intent. The key used to
            // be the bare pledge id, which broke abandoned-cart reclaim: a
            // backer who came back with a different reward reused the
            // same pledge id, DC matched the old session under that key
            // (different amount, or already expired) and refused, and
            // every retry hit the same wall. Mode and amount in the key
            // give a changed cart a fresh session; a dead or refused
            // session gets one more try under a one-off key.
            let dcSession = await createDcCheckoutSession({
              ...sessionInput,
              // The surface is part of the key: an embed session (no auto
              // redirect) reused by a phone would strand the backer on DC's
              // success page.
              idempotencyKey: `${pledge.id}:${sessionMode}:${useSavedCardFlow ? 0 : amountCents}${checkoutSurface === "redirect" ? ":redirect" : ""}`,
            });
            const deadReuse =
              dcSession.success &&
              dcSession.reused &&
              (dcSession.status === "expired" || dcSession.status === "canceled" || dcSession.status === "failed");
            if (!dcSession.success || deadReuse) {
              pledgeLogger.warn(
                {
                  correlationId,
                  pledgeId: pledge.id,
                  err: dcSession.success ? `reused ${dcSession.status} session` : dcSession.error,
                },
                "DC checkout session unusable under the cart key; retrying with a fresh key"
              );
              dcSession = await createDcCheckoutSession({
                ...sessionInput,
                idempotencyKey: `${pledge.id}:${Date.now()}`,
              });
            }

            if (!dcSession.success) {
              pledgeLogger.error(
                { correlationId, pledgeId: pledge.id, err: dcSession.error },
                "Failed to create DC hosted-checkout session"
              );
              await db.pledgeAddon.deleteMany({ where: { pledgeId: pledge.id } });
              await db.pledge.deleteMany({ where: { id: pledge.id } });
              return NextResponse.json(
                { error: dcSession.error || "Failed to initialize payment" },
                { status: 502 }
              );
            }

            await db.pledge.update({
              where: { id: pledge.id },
              data: { divinityCoinCheckoutSessionId: dcSession.sessionId },
            });

            metrics.pledgesCreated.inc({ status: "pending", processor: "divinitycoin" });
            if (dcSession.reused && dcSession.status === "complete") {
              // The backer already paid on this session (came back after a
              // dropped return). The frame fires complete immediately and
              // confirm-dc-checkout commits it.
              pledgeLogger.warn(
                { correlationId, pledgeId: pledge.id, sessionId: dcSession.sessionId },
                "DC returned an already-completed session for this pledge; confirm path will commit it"
              );
            }
            metrics.dcHostedCheckoutSessions.inc({ state: dcSession.reused ? "reused" : "created" });
            metrics.pledgesByDcFlow.inc({ flow: "hosted_checkout" });
            pledgeLogger.info(
              { correlationId, pledgeId: pledge.id, sessionId: dcSession.sessionId, checkoutSurface },
              "DC hosted-checkout session ready"
            );

            return NextResponse.json({
              paymentMethod: "DIVINITYCOIN",
              type: "hosted_checkout",
              checkoutUrl: dcSession.checkoutUrl,
              sessionId: dcSession.sessionId,
              checkoutSurface,
              pledgeId: pledge.id,
              chargedImmediately: !useSavedCardFlow,
            });
          }

          // Inline Stripe Elements path (pre-Phase-2 default; remains
          // the live path when the flag is off and during the rollout
          // soak in Phase 3).
          metrics.pledgesByDcFlow.inc({ flow: "elements" });

          const dcAbortController = new AbortController();
          const dcTimeout = setTimeout(() => dcAbortController.abort(), 15000); // 15s timeout
          // Branch the DC API call: SetupIntent for AoN-unfunded, regular
          // PaymentIntent for KIA / already-funded AoN.
          const action = useSavedCardFlow ? "create-setup-intent" : "create-payment-intent";
          const reqBody: Record<string, unknown> = useSavedCardFlow
            ? {
                platformUserId: session.user.id,
                email: userRecord?.email || "",
                name: userRecord?.name || "",
              }
            : {
                amount: Math.round(data.amount * 100),
                currency: "usd",
                platformUserId: session.user.id,
                email: userRecord?.email || "",
                name: userRecord?.name || "",
                pledgeId: pledge.id,
                projectId: data.projectId,
              };
          let dcResponse: Response;
          try {
            dcResponse = await fetch(`${dcConfig.baseUrl}?action=${action}`, {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${dcConfig.apiKey}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(reqBody),
              signal: dcAbortController.signal,
            });
          } finally {
            clearTimeout(dcTimeout);
          }

          const dcResult = await dcResponse.json();
          if (!dcResponse.ok || !dcResult.success) {
            pledgeLogger.error({ correlationId, pledgeId: pledge.id, dcResult }, "Failed to create DivinityCoin intent");
            await db.pledgeAddon.deleteMany({ where: { pledgeId: pledge.id } });
            await db.pledge.deleteMany({ where: { id: pledge.id } });
            return NextResponse.json(
              { error: dcResult.error || "Failed to initialize payment" },
              { status: 502 }
            );
          }

          if (useSavedCardFlow) {
            // Save the SetupIntent id on the pledge. The pm_... id will
            // be persisted by /api/pledges/[id]/confirm-dc-setup once the
            // browser finishes Stripe Elements confirmation.
            // updateMany so a concurrent abandon-cleanup that soft-
            // deleted the pledge between create and this stamp doesn't
            // throw P2025 (the catch below would mis-log this as a DC
            // API error and the cleanup deleteMany would no-op anyway).
            await db.pledge.updateMany({
              where: { id: pledge.id, deletedAt: null },
              data: { divinityCoinSetupIntentId: dcResult.setupIntentId },
            });
            metrics.pledgesCreated.inc({ status: "pending", processor: "divinitycoin" });
            return NextResponse.json({
              paymentMethod: "DIVINITYCOIN",
              type: "setup_intent",
              clientSecret: dcResult.clientSecret,
              publishableKey: dcResult.publishableKey,
              setupIntentId: dcResult.setupIntentId,
              pledgeId: pledge.id,
              chargedImmediately: false,
            });
          }

          // updateMany so a concurrent soft-delete doesn't throw P2025
          // and trip the catch as a misleading "DivinityCoin API error".
          await db.pledge.updateMany({
            where: { id: pledge.id, deletedAt: null },
            data: { divinityCoinPaymentId: dcResult.paymentIntentId },
          });

          metrics.pledgesCreated.inc({ status: "pending", processor: "divinitycoin" });
          return NextResponse.json({
            paymentMethod: "DIVINITYCOIN",
            type: "payment_intent",
            clientSecret: dcResult.clientSecret,
            publishableKey: dcResult.publishableKey,
            pledgeId: pledge.id,
            chargedImmediately: true,
          });
        } catch (dcError) {
          const isTimeout = dcError instanceof Error && dcError.name === "AbortError";
          pledgeLogger.error({ correlationId, pledgeId: pledge.id, err: dcError instanceof Error ? dcError.message : String(dcError), isTimeout }, "DivinityCoin API error");
          await db.pledgeAddon.deleteMany({ where: { pledgeId: pledge.id } });
          await db.pledge.deleteMany({ where: { id: pledge.id } });
          const errMsg = isTimeout
            ? "Payment processor timed out. Please try again."
            : dcError instanceof Error && dcError.message.includes("not configured")
            ? "Payment processor not configured. Please contact support."
            : "Failed to connect to payment processor. Please try again.";
          return NextResponse.json({ error: errMsg }, { status: 502 });
        }
      }

      // Whop payment processor
      if (checkoutProcessor === "WHOP") {
        try {
          // Same rule as the Divinity Payments branch: an All-or-Nothing
          // campaign below its goal saves the card and charges when it
          // funds; everything else charges now.
          const whopSaveCard =
            project.campaignType !== "KEEP_IT_ALL" && liveRaised < Number(project.goalAmount);
          const result = await createWhopPayment({
            saveCard: whopSaveCard,
            projectId: data.projectId,
            rewardId: data.rewardId,
            addons: addonsWithQuantity,
            amount: data.amount,
            userId: session.user.id,
            sourceCampaignId,
            shippingAmount: data.shippingAmount || 0,
            shippingAddress: resolvedShippingAddress,
          });

          metrics.pledgesCreated.inc({ status: "pending", processor: "whop" });
          return NextResponse.json({
            paymentMethod: "WHOP",
            // whop_setup: the embed saves a card and charges nothing.
            type: whopSaveCard ? "whop_setup" : "whop_checkout",
            whopSessionId: result.sessionId,
            pledgeId: result.pledgeId,
            chargedImmediately: !whopSaveCard,
          });
        } catch (whopError) {
          if (whopError instanceof WhopAlreadyPaidError) {
            // They paid on an earlier visit and the site had not heard.
            // It is recorded now: show the pledge, not another card form.
            pledgeLogger.warn({ correlationId, pledgeId: whopError.pledgeId }, "Backer had already paid; recorded the earlier Whop checkout");
            return NextResponse.json({ paymentMethod: "WHOP", alreadyPaid: true, pledgeId: whopError.pledgeId });
          }
          pledgeLogger.error({ correlationId, err: whopError instanceof Error ? whopError.message : String(whopError) }, "Whop payment creation error");
          return NextResponse.json(
            { error: whopError instanceof Error ? whopError.message : "Failed to initialize Whop payment" },
            { status: 502 }
          );
        }
      }

      // Unsupported payment processor. Stripe is no longer accepted, and
      // PayPal was withdrawn — a campaign still set to PAYPAL or
      // PAYPAL_CONNECT lands here, so the message has to be something a
      // backer can act on rather than a bare rejection.
      return NextResponse.json(
        {
          error:
            "This campaign can't take pledges through its current payment method. Please contact the creator or platform support.",
        },
        { status: 400 }
      );
    } catch (error) {
      const durationSec = (Date.now() - startTime) / 1000;
      metrics.httpRequestsTotal.inc({ method: "POST", path: "/api/pledges", status: "500" });
      metrics.httpRequestDuration.observe({ method: "POST", path: "/api/pledges" }, durationSec);
      pledgeLogger.error({ correlationId, err: error instanceof Error ? error.message : String(error) }, "Create pledge error");
      if (error instanceof z.ZodError) {
        const errorMessage = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ');
        return NextResponse.json({ error: errorMessage }, { status: 400 });
      }
      return NextResponse.json(
        { error: "Failed to create pledge" },
        { status: 500 }
      );
    }
  });
}

export async function GET(req: NextRequest) {
  return withCorrelation(req, async (correlationId) => {
    try {
      const session = await auth();
      if (!session?.user?.id) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }

      const { searchParams } = new URL(req.url);
      const projectId = searchParams.get("projectId");

      const where = projectId
        ? { userId: session.user.id, projectId, deletedAt: null }
        : { userId: session.user.id, deletedAt: null };

      const pledges = await db.pledge.findMany({
        where,
        include: {
          project: {
            select: {
              id: true,
              title: true,
              slug: true,
              imageUrl: true,
              status: true,
            },
          },
          reward: {
            select: {
              id: true,
              title: true,
              amount: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      // Convert Decimal fields to numbers for JSON serialization
      const serializedPledges = pledges.map(pledge => ({
        ...pledge,
        amount: Number(pledge.amount),
        reward: pledge.reward ? {
          ...pledge.reward,
          amount: Number(pledge.reward.amount),
        } : null,
      }));

      return NextResponse.json({ pledges: serializedPledges });
    } catch (error) {
      pledgeLogger.error({ correlationId, err: error instanceof Error ? error.message : String(error) }, "Get pledges error");
      return NextResponse.json(
        { error: "Failed to fetch pledges" },
        { status: 500 }
      );
    }
  });
}

/**
 * Permanently delete stale abandoned cart pledges for a project.
 * Only deletes PENDING pledges older than the cutoff that have no payment evidence.
 */
async function cleanupAbandonedCarts(projectId: string, olderThan: Date) {
  const staleWhere = {
    projectId,
    status: "PENDING" as const,
    deletedAt: null,
    createdAt: { lt: olderThan },
    stripePaymentMethodId: null,
    confirmationEmailSent: false,
    // Exclude PayPal pledges that have been approved but not yet captured
    paypalOrderId: null,
    // Exclude DivinityCoin pledges that have a payment ID (payment was initiated, webhook may be in flight)
    divinityCoinPaymentId: null,
    // A saved card is a live AoN pledge waiting for the success cron —
    // deleting it strands the card and loses the pledge. The 48h cleanup
    // cron had this guard; this in-route copy was missing it, and the
    // setup-intent recovery path (which stamps a recovered pm_... onto a
    // PENDING pledge) made the hole reachable within the hour.
    divinityCoinPaymentMethodId: null,
    // An open setup intent / hosted session / Whop checkout means the
    // backer may be mid-payment right now — the webhook may still land.
    divinityCoinSetupIntentId: null,
    divinityCoinCheckoutSessionId: null,
    whopCheckoutId: null,
  };

  const stalePledges = await db.pledge.findMany({
    where: staleWhere,
    select: { id: true },
  });

  if (stalePledges.length === 0) return;

  const ids = stalePledges.map((p) => p.id);

  const dcTransactions = await db.divinityCoinTransaction.findMany({
    where: { pledgeId: { in: ids }, type: "PAYMENT" },
    select: { pledgeId: true },
  });
  const dcPaidIds = new Set(dcTransactions.map((t: { pledgeId: string | null }) => t.pledgeId).filter((id: string | null): id is string => id !== null));
  const toDelete = ids.filter((id) => !dcPaidIds.has(id));

  if (toDelete.length === 0) return;

  await db.pledgeAddon.deleteMany({ where: { pledgeId: { in: toDelete } } });
  await db.emailLog.deleteMany({ where: { pledgeId: { in: toDelete } } });
  // TOCTOU guard: re-apply the full stale filter so a pledge that completed
  // checkout between the findMany and here (e.g. user returned seconds before
  // this ran) is NOT wrongly deleted. Combining `id IN (...)` with the filter
  // ensures only pledges still matching the stale criteria get removed.
  await db.pledge.deleteMany({
    where: {
      ...staleWhere,
      id: { in: toDelete },
    },
  });

  pledgeLogger.info({ projectId, count: toDelete.length }, "Auto-cleaned abandoned carts");
}
