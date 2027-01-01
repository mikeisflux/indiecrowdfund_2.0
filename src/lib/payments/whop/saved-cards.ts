import { getWhopClient, getWhopConfig } from "./config";
import { logger } from "@/lib/logger";

const log = logger.child({ module: "whop-saved-cards" });

/**
 * Saved cards on Whop: what an All-or-Nothing pledge needs.
 *
 * A backer of an All-or-Nothing campaign that has not reached its goal is
 * not charged. They save a card (a Whop checkout in "setup" mode, which
 * creates a setup intent and a reusable payment method), and the card is
 * charged off-session when the campaign funds.
 *
 * No card data passes through here: Whop's embedded checkout collects the
 * card, and we keep only Whop's payment method id and member id.
 */

export interface WhopSavedCard {
  setupIntentId: string;
  paymentMethodId: string;
  memberId: string;
  cardBrand: string | null;
  cardLast4: string | null;
}

interface SetupIntentLike {
  id: string;
  status: string;
  error_message?: string | null;
  checkout_configuration?: { id: string } | null;
  member?: { id: string } | null;
  payment_method?: { id: string; card?: { brand?: string | null; last4?: string | null } | null } | null;
  metadata?: Record<string, unknown> | null;
}

/** The saved card a succeeded setup intent produced, or null if it is not usable yet. */
export function savedCardFromSetupIntent(intent: SetupIntentLike | null | undefined): WhopSavedCard | null {
  if (!intent || intent.status !== "succeeded") return null;
  const paymentMethodId = intent.payment_method?.id;
  const memberId = intent.member?.id;
  if (!paymentMethodId || !memberId) return null;
  return {
    setupIntentId: intent.id,
    paymentMethodId,
    memberId,
    cardBrand: intent.payment_method?.card?.brand ?? null,
    cardLast4: intent.payment_method?.card?.last4 ?? null,
  };
}

/** Open a Whop checkout that saves a card and charges nothing. */
export async function createWhopSetupCheckout(input: {
  pledgeId: string;
  projectId: string;
  userId: string;
  /** "pledge_setup" for a new pledge, "pledge_card_update" when replacing a failed card. */
  purpose?: "pledge_setup" | "pledge_card_update";
}): Promise<{ sessionId: string }> {
  const config = await getWhopConfig();
  const client = await getWhopClient();
  const checkout = await client.checkoutConfigurations.create({
    company_id: config.companyId,
    mode: "setup",
    currency: "usd",
    metadata: {
      pledgeId: input.pledgeId,
      projectId: input.projectId,
      userId: input.userId,
      type: input.purpose ?? "pledge_setup",
    },
  });
  if (!checkout?.id) throw new Error("Whop did not return a checkout id");
  log.info({ pledgeId: input.pledgeId, sessionId: checkout.id, purpose: input.purpose ?? "pledge_setup" }, "Whop setup checkout created");
  return { sessionId: checkout.id };
}

export type WhopSetupLookup =
  | { status: "succeeded"; card: WhopSavedCard }
  | { status: "processing" | "requires_action" | "canceled"; error: string | null }
  | { status: "not_found" };

/**
 * Find the setup intent a setup checkout produced. Whop has no lookup by
 * checkout id, so this pages the company's recent setup intents, newest
 * first, and matches on the checkout configuration.
 */
export async function findWhopSetupIntent(checkoutConfigId: string, createdAfter?: Date): Promise<WhopSetupLookup> {
  const config = await getWhopConfig();
  const client = await getWhopClient();
  const since = createdAfter ?? new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  let seen = 0;
  for await (const intent of client.setupIntents.list({
    company_id: config.companyId,
    created_after: since.toISOString(),
    direction: "desc",
    first: 50,
  })) {
    const candidate = intent as unknown as SetupIntentLike;
    if (candidate.checkout_configuration?.id === checkoutConfigId) {
      const card = savedCardFromSetupIntent(candidate);
      if (card) return { status: "succeeded", card };
      if (candidate.status === "succeeded") {
        // Succeeded but the list row lacks the member or method: read it whole.
        const full = (await client.setupIntents.retrieve(candidate.id)) as unknown as SetupIntentLike;
        const fullCard = savedCardFromSetupIntent(full);
        if (fullCard) return { status: "succeeded", card: fullCard };
        return { status: "processing", error: "Whop saved the card but has not attached it yet" };
      }
      return {
        status: candidate.status as "processing" | "requires_action" | "canceled",
        error: candidate.error_message ?? null,
      };
    }
    if (++seen >= 500) break;
  }
  return { status: "not_found" };
}

/**
 * Read one setup intent by id (the embedded checkout hands the id to the
 * browser when the card is saved). `checkoutConfigId` is returned so the
 * caller can confirm the intent belongs to the checkout it opened; an id
 * from the browser proves nothing on its own.
 */
export async function getWhopSetupIntent(
  setupIntentId: string
): Promise<{ lookup: WhopSetupLookup; checkoutConfigId: string | null }> {
  const client = await getWhopClient();
  const intent = (await client.setupIntents.retrieve(setupIntentId)) as unknown as SetupIntentLike;
  const checkoutConfigId = intent.checkout_configuration?.id ?? null;
  const card = savedCardFromSetupIntent(intent);
  if (card) return { lookup: { status: "succeeded", card }, checkoutConfigId };
  if (intent.status === "succeeded") {
    return { lookup: { status: "processing", error: "Whop saved the card but has not attached it yet" }, checkoutConfigId };
  }
  return {
    lookup: {
      status: intent.status as "processing" | "requires_action" | "canceled",
      error: intent.error_message ?? null,
    },
    checkoutConfigId,
  };
}

/**
 * The saved card for a setup checkout, however it can be found: by the
 * setup intent id the browser reported (fast, and verified against the
 * checkout), else by searching recent setup intents for the checkout.
 */
export async function resolveWhopSavedCard(input: {
  checkoutConfigId: string;
  setupIntentId?: string | null;
  createdAfter?: Date;
}): Promise<WhopSetupLookup> {
  if (input.setupIntentId && /^[A-Za-z0-9_-]{4,80}$/.test(input.setupIntentId)) {
    try {
      const direct = await getWhopSetupIntent(input.setupIntentId);
      if (direct.checkoutConfigId === input.checkoutConfigId) return direct.lookup;
      log.warn(
        { setupIntentId: input.setupIntentId, expected: input.checkoutConfigId, got: direct.checkoutConfigId },
        "Setup intent does not belong to this checkout; ignoring it"
      );
    } catch (err) {
      log.warn({ setupIntentId: input.setupIntentId, err: String(err) }, "Setup intent lookup by id failed; searching instead");
    }
  }
  return findWhopSetupIntent(input.checkoutConfigId, input.createdAfter);
}

export type WhopChargeResult =
  /** Money taken. */
  | { outcome: "paid"; paymentId: string }
  /** Whop accepted the charge and is still processing it; the payment webhook settles the pledge. */
  | { outcome: "pending"; paymentId: string }
  /** A clear no from the bank or from Whop. Safe to retry later as a new attempt. */
  | { outcome: "declined"; paymentId: string | null; reason: string }
  /** No answer (timeout, 5xx). A charge may exist: retry with the SAME idempotency key. */
  | { outcome: "unknown"; reason: string };

/**
 * Charge a saved card off-session. `idempotencyKey` must be stable for one
 * attempt and change only after a decided decline, exactly like the
 * Divinity Payments saved-card charge: it is what stops a retry after a
 * timeout from charging the backer twice.
 */
export async function chargeWhopSavedCard(input: {
  memberId: string;
  paymentMethodId: string;
  amountCents: number;
  pledgeId: string;
  projectId: string;
  userId: string;
  description: string;
  idempotencyKey: string;
}): Promise<WhopChargeResult> {
  const config = await getWhopConfig();
  const client = await getWhopClient();
  try {
    const payment = await client.payments.create(
      {
        company_id: config.companyId,
        member_id: input.memberId,
        payment_method_id: input.paymentMethodId,
        plan: {
          currency: "usd",
          initial_price: input.amountCents / 100,
          plan_type: "one_time",
          description: input.description.slice(0, 200),
        },
        metadata: {
          pledgeId: input.pledgeId,
          projectId: input.projectId,
          userId: input.userId,
          type: "pledge_charge",
        },
      },
      { idempotencyKey: input.idempotencyKey, maxRetries: 0 }
    );
    const status = payment.status;
    const substatus = payment.substatus;
    if (status === "paid" || substatus === "succeeded") return { outcome: "paid", paymentId: payment.id };
    if (substatus === "failed" || substatus === "canceled" || status === "void" || status === "uncollectible") {
      return { outcome: "declined", paymentId: payment.id, reason: payment.failure_message || `Card charge ${substatus || status}` };
    }
    return { outcome: "pending", paymentId: payment.id };
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    const message = err instanceof Error ? err.message : String(err);
    // Only a refusal that is clearly about the card counts as a decline.
    // Every other error (bad credentials, a rejected request, rate limits,
    // 5xx, timeouts) is "no decision": declines eventually fail a pledge,
    // and a configuration fault on our side must never do that to a backer.
    const aboutTheCard = /declin|insufficient|expired|card|payment method|authentication required/i.test(message);
    if (status === 402 || ((status === 400 || status === 422) && aboutTheCard)) {
      log.warn({ pledgeId: input.pledgeId, status, err: message }, "Whop refused the saved-card charge");
      return { outcome: "declined", paymentId: null, reason: message };
    }
    log.error({ pledgeId: input.pledgeId, status, err: message }, "Whop saved-card charge: no decision");
    return { outcome: "unknown", reason: message };
  }
}
