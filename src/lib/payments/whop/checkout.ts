import Whop from "@whop/sdk";
import { db } from "@/lib/db";
import { createWhopSetupCheckout } from "./saved-cards";
import { getWhopConfig } from "./config";
import { logger } from "@/lib/logger";

const whopCheckoutLogger = logger.child({ module: "whop-checkout" });

interface AddonWithQuantity {
  id: string;
  quantity: number;
}

interface CreateWhopPaymentParams {
  projectId: string;
  rewardId: string | null | undefined;
  addons: AddonWithQuantity[];
  amount: number;
  userId: string;
  sourceCampaignId?: string;
  shippingAmount?: number;
  // Default shipping address resolved by /api/pledges from the user's
  // saved profile address. Attached to the Pledge row for fulfillment.
  shippingAddress?: {
    name: string;
    address1: string;
    address2?: string;
    city: string;
    state: string;
    zip: string;
    country: string;
    phone?: string;
  };
  /** Save the card and charge later (All-or-Nothing below goal) instead of charging now. */
  saveCard?: boolean;
}

/**
 * Creates a Whop checkout configuration and a pending pledge.
 * Returns the Whop sessionId (ch_xxx) and pledgeId.
 */
export async function createWhopPayment({
  projectId,
  rewardId,
  addons,
  amount,
  userId,
  sourceCampaignId,
  shippingAmount = 0,
  shippingAddress,
  saveCard = false,
}: CreateWhopPaymentParams) {
  const config = await getWhopConfig();

  const project = await db.project.findFirst({ where: { id: projectId, deletedAt: null },
    select: { id: true, title: true },
  });

  if (!project) throw new Error("Project not found");

  const normalizedRewardId = rewardId && rewardId !== "no-reward" ? rewardId : null;

  // Calculate reward amount
  let rewardAmount = 0;
  if (normalizedRewardId) {
    const reward = await db.reward.findUnique({
      where: { id: normalizedRewardId },
      select: { amount: true },
    });
    rewardAmount = reward ? Number(reward.amount) : 0;
  }

  // Calculate addons amount
  let addonsAmount = 0;
  const addonPriceMap = new Map<string, number>();
  if (addons.length > 0) {
    const addonRecords = await db.reward.findMany({
      where: { id: { in: addons.map(a => a.id) }, type: "ADDON" },
      select: { id: true, amount: true },
    });
    addonRecords.forEach(a => addonPriceMap.set(a.id, Number(a.amount)));
    addonsAmount = addons.reduce((sum, addon) => {
      return sum + (addonPriceMap.get(addon.id) || 0) * addon.quantity;
    }, 0);
  }

  // Block if user already has a completed pledge
  const existingCompleted = await db.pledge.findFirst({
    where: { userId, projectId, deletedAt: null, status: "COMPLETED" },
  });
  if (existingCompleted) {
    throw new Error("You have already backed this project. Visit your backer dashboard to manage your pledge.");
  }

  // A pledge that is not charged yet (an All-or-Nothing pledge with a card
  // on file) is still a pledge. Without this the same backer could pledge
  // twice: once with a saved card and again after the campaign funds.
  const committedElsewhere = await db.pledge.findFirst({
    where: {
      userId,
      projectId,
      deletedAt: null,
      status: "PENDING",
      // Any processor. A PENDING pledge that is committed or has a card on
      // file is a saved-card pledge waiting for the campaign to fund,
      // whether the card sits with Divinity Payments or with Whop.
      OR: [
        { confirmationEmailSent: true },
        { divinityCoinPaymentMethodId: { not: null } },
        { whopPaymentMethodId: { not: null } },
      ],
    },
    select: { id: true },
  });
  if (committedElsewhere) {
    throw new Error("You have already backed this project. Visit your backer dashboard to manage your pledge.");
  }

  // Clear stale pending Whop carts for this user+project — but ONLY
  // genuinely stale ones. This used to delete EVERY PENDING Whop pledge
  // with no age or payment-evidence guard, so a backer double-opening
  // checkout (second tab, back-button retry) deleted a pledge whose
  // payment_succeeded webhook was still in flight; the webhook then found
  // no pledge for metadata.pledgeId and the money was silently dropped.
  // Keep anything recent enough that a payment could be mid-flight, and
  // anything already holding a checkout/payment reference or committed.
  const stalePending = await db.pledge.findMany({
    where: {
      userId,
      projectId,
      paymentProcessor: "WHOP",
      status: "PENDING",
      deletedAt: null,
      confirmationEmailSent: false,
      whopPaymentId: null,
      // A card was saved but the commit has not landed yet: not abandoned.
      whopPaymentMethodId: null,
      // A live checkout config means the Whop embed may be open right
      // now. Only reap it once it's stale by age (well past Whop's
      // session lifetime) — the createdAt bound below.
      createdAt: { lt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    },
    select: { id: true },
  });
  if (stalePending.length > 0) {
    const ids = stalePending.map(p => p.id);
    await db.pledgeAddon.deleteMany({ where: { pledgeId: { in: ids } } });
    await db.pledge.deleteMany({ where: { id: { in: ids } } });
  }

  // Create pending pledge
  const pledge = await db.pledge.create({
    data: {
      userId,
      projectId,
      rewardId: normalizedRewardId,
      amount,
      rewardAmount,
      addonsAmount,
      shippingAmount,
      paymentProcessor: "WHOP",
      status: "PENDING",
      // false = All-or-Nothing below goal: the card is saved now and
      // charged by the funded-campaign cron.
      chargedImmediately: !saveCard,
      shippingAddress: shippingAddress
        ? (shippingAddress as unknown as Record<string, unknown>)
        : undefined,
      ...(sourceCampaignId ? { sourceCampaignId } : {}),
    },
  });

  if (addons.length > 0) {
    await db.pledgeAddon.createMany({
      data: addons.map(addon => ({
        pledgeId: pledge.id,
        addonId: addon.id,
        quantity: addon.quantity,
        amount: (addonPriceMap.get(addon.id) || 0) * addon.quantity,
      })),
    });
  }

  // Create the Whop checkout. Setup mode saves the card and charges
  // nothing; payment mode charges the pledge amount now.
  let sessionId: string;
  try {
    if (saveCard) {
      sessionId = (await createWhopSetupCheckout({ pledgeId: pledge.id, projectId, userId })).sessionId;
    } else {
      const client = new Whop({ apiKey: config.apiKey });
      const checkoutConfig = await client.checkoutConfigurations.create({
        plan: {
          company_id: config.companyId,
          currency: "usd",
          initial_price: amount,
          plan_type: "one_time",
          release_method: "buy_now",
        },
        metadata: {
          pledgeId: pledge.id,
          projectId,
          userId,
        },
      });
      sessionId = checkoutConfig.id;
    }
  } catch (err) {
    // No checkout means the backer has nothing to pay with: remove the
    // cart so it does not linger as a pledge that can never be completed.
    await db.pledgeAddon.deleteMany({ where: { pledgeId: pledge.id } }).catch(() => {});
    await db.pledge.deleteMany({ where: { id: pledge.id, confirmationEmailSent: false } }).catch(() => {});
    throw err;
  }



  // Save Whop session ID to pledge. updateMany guards against a
  // concurrent soft-delete between pledge.create above and this stamp.
  await db.pledge.updateMany({
    where: { id: pledge.id, deletedAt: null },
    data: { whopCheckoutId: sessionId },
  });

  whopCheckoutLogger.info({ pledgeId: pledge.id, sessionId }, "Whop checkout configuration created");

  return {
    sessionId,
    pledgeId: pledge.id,
    savedCard: saveCard,
  };
}
