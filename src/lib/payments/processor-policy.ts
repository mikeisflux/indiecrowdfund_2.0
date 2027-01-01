import { db } from "@/lib/db";
import { logger } from "@/lib/logger";

const log = logger.child({ module: "processor-policy" });

/**
 * Which processor takes a NEW payment.
 *
 * `Project.paymentProcessor` says where a campaign was set up. It does not
 * by itself decide where the next dollar goes: when the platform switch
 * `PlatformSettings.routeNewPaymentsToWhop` is on, a Divinity Payments
 * campaign takes every new payment through Whop.
 *
 * The rule has two halves and both matter:
 *
 *   1. NEW money (checkout, add-ons, upgrades, balances, survey charges)
 *      asks this module which processor to open the payment on.
 *   2. Money that was ALREADY taken follows the pledge, never the project:
 *      a refund, capture or dispute goes to `Pledge.paymentProcessor`. A
 *      campaign can hold Divinity Payments pledges and Whop pledges side by
 *      side, so anything that reads the project's processor to act on an
 *      existing pledge is a bug.
 *
 * Every route that opens a payment must go through here. Do not branch on
 * `project.paymentProcessor` to decide how to charge.
 */

export type ProcessorName = "STRIPE" | "DIVINITYCOIN" | "PAYPAL" | "PAYPAL_CONNECT" | "WHOP" | "NMI";

/**
 * Whop can save a card now and charge it later, which is what an
 * All-or-Nothing campaign below its goal needs (setup-mode checkout, then
 * an off-session charge by the funded-campaign cron; see
 * whop/saved-cards.ts). With this true, routing sends every new pledge to
 * Whop. Set it false to keep All-or-Nothing pledges below goal on Divinity
 * Payments if the Whop saved-card flow has to be taken out of service.
 */
export const WHOP_SUPPORTS_SAVED_CARD = true;

export interface CheckoutCampaign {
  paymentProcessor: string | null | undefined;
  campaignType?: string | null;
  goalAmount?: unknown;
}

/**
 * Pure rule for a brand new pledge. `raised` is the campaign's live total.
 */
export function resolveCheckoutProcessor(
  campaign: CheckoutCampaign,
  raised: number,
  whopSwitchOn: boolean,
  whopSavesCards: boolean = WHOP_SUPPORTS_SAVED_CARD
): string {
  const stored = campaign.paymentProcessor || "STRIPE";
  if (!whopSwitchOn || stored !== "DIVINITYCOIN") return stored;
  const chargesNow =
    campaign.campaignType === "KEEP_IT_ALL" || raised >= Number(campaign.goalAmount ?? Infinity);
  if (chargesNow || whopSavesCards) return "WHOP";
  return stored;
}

/**
 * Pure rule for extra money on an order that already exists (add-ons, an
 * upgrade, a balance, a survey charge). These always charge immediately, so
 * there is no saved-card exception.
 */
export function resolveUpchargeProcessor(projectProcessor: string | null | undefined, whopSwitchOn: boolean): string {
  const stored = projectProcessor || "STRIPE";
  return whopSwitchOn && stored === "DIVINITYCOIN" ? "WHOP" : stored;
}

// Short cache: the switch is read on every checkout. Each pm2 worker keeps
// its own copy, so a change reaches all of them within CACHE_TTL.
const CACHE_TTL = 15 * 1000;
let cached: { on: boolean; expires: number } | null = null;

export async function isWhopRoutingOn(): Promise<boolean> {
  if (cached && Date.now() < cached.expires) return cached.on;
  try {
    const settings = await db.platformSettings.findUnique({
      where: { id: "default" },
      select: { routeNewPaymentsToWhop: true },
    });
    const on = !!settings?.routeNewPaymentsToWhop;
    cached = { on, expires: Date.now() + CACHE_TTL };
    return on;
  } catch (err) {
    // Fail towards the campaign's own processor: a settings read error must
    // not take checkout down, and must not silently reroute money either.
    log.error({ err: String(err) }, "Could not read payment routing; using each campaign's own processor");
    return cached?.on ?? false;
  }
}

export function invalidateWhopRoutingCache() {
  cached = null;
}

/** Processor for a brand new pledge on this campaign. */
export async function checkoutProcessorFor(campaign: CheckoutCampaign, raised: number): Promise<string> {
  return resolveCheckoutProcessor(campaign, raised, await isWhopRoutingOn());
}

/** Processor for extra money on an existing order of this campaign. */
export async function upchargeProcessorFor(projectProcessor: string | null | undefined): Promise<string> {
  return resolveUpchargeProcessor(projectProcessor, await isWhopRoutingOn());
}
