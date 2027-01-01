// The statement-descriptor acknowledgement every payer completes before a
// charge can run. Shared by the checkout component and the recording route.
//
// Card networks treat "I didn't recognise the charge" as the default fraud
// story. A backer who typed the descriptor themselves, with the time and IP
// recorded, is the strongest evidence we can put in front of the bank.

/** What shows on the cardholder's statement for DivinityCoin charges. */
export const STATEMENT_DESCRIPTOR = "DIVINITYPAY";

/** What the backer must type. Compared case-insensitively; spaces and punctuation ignored. */
export const DESCRIPTOR_TYPED_VALUE = "DivinityPay";

export const DESCRIPTOR_ACK_STATEMENT =
  "I acknowledge and confirm that the charge will appear on my bill as DIVINITYPAY and my IP address will be logged to support this charge.";

/**
 * What shows on the cardholder's statement for Whop charges: Whop's fixed
 * "WHOP*" prefix followed by the descriptor saved in the Whop dashboard
 * (Settings, statement descriptor). If that is changed in Whop, change it
 * here too: a backer who acknowledged one name and sees another on their
 * statement is exactly the dispute this acknowledgement exists to prevent.
 */
export const WHOP_STATEMENT_DESCRIPTOR = "WHOP*INDIECF";

/** Typed without the symbol; only the letters are compared. */
export const WHOP_DESCRIPTOR_TYPED_VALUE = "WHOP INDIECF";

/** The acknowledgement a payer gives, which depends on who charges the card. */
export interface DescriptorTerms {
  /** The processor these terms are for. */
  processor: "DIVINITYCOIN" | "WHOP";
  /** Exactly what the card statement shows. */
  descriptor: string;
  /** What the backer is asked to type. */
  typedValue: string;
  /** The sentence they confirm. */
  statement: string;
}

const DIVINITY_TERMS: DescriptorTerms = {
  processor: "DIVINITYCOIN",
  descriptor: STATEMENT_DESCRIPTOR,
  typedValue: DESCRIPTOR_TYPED_VALUE,
  statement: DESCRIPTOR_ACK_STATEMENT,
};

const WHOP_TERMS: DescriptorTerms = {
  processor: "WHOP",
  descriptor: WHOP_STATEMENT_DESCRIPTOR,
  typedValue: WHOP_DESCRIPTOR_TYPED_VALUE,
  statement: `I acknowledge and confirm that the charge will appear on my bill as ${WHOP_STATEMENT_DESCRIPTOR} and my IP address will be logged to support this charge.`,
};

/** The terms for the processor that will charge the card. */
export function descriptorTermsFor(processor: string | null | undefined): DescriptorTerms {
  return processor === "WHOP" ? WHOP_TERMS : DIVINITY_TERMS;
}

/**
 * Which processor charges the card on a given payment surface. A campaign
 * can hold money on two processors, so this cannot be read off the campaign:
 *   - a new pledge, or a saved card being charged (Order Lock), is charged
 *     by the pledge's own processor;
 *   - extra money on an order that already exists (add-ons, a top-up, a
 *     survey charge) goes wherever new charges are routed today.
 */
export function pickDescriptorProcessor(input: {
  surface: string;
  pledgeProcessor: string | null | undefined;
  /** The pledge is a real order already: paid, or committed with a saved card. */
  pledgeIsPlaced: boolean;
  /** Where an upcharge on this campaign is taken right now. */
  upchargeProcessor: string;
}): string {
  if (input.surface === "complete-with-dc") return "DIVINITYCOIN";
  if (input.surface === "order-lock") return input.pledgeProcessor || input.upchargeProcessor;
  if (input.surface === "top-up" || input.surface === "survey-addons") return input.upchargeProcessor;
  // "checkout": the pledge page, which is also where add-ons are paid for.
  return input.pledgeIsPlaced ? input.upchargeProcessor : input.pledgeProcessor || input.upchargeProcessor;
}

/**
 * Only the letters matter. Phone keyboards add a space, a trailing full
 * stop or a hyphen on their own ("Divinity Pay.", "Divinity-pay"), and a
 * backer who typed the word is a backer who typed the word. Case has
 * never mattered either; a quarter of acknowledgements arrive as
 * DIVINITYPAY or divinitypay.
 */
export function normalizeDescriptorTyped(typed: string): string {
  return typed.replace(/[^a-z]/gi, "").toLowerCase();
}

/** Did the backer type the descriptor for these terms? Defaults to Divinity Payments. */
export function descriptorTypedMatches(typed: string, terms: DescriptorTerms = DIVINITY_TERMS): boolean {
  return normalizeDescriptorTyped(typed) === normalizeDescriptorTyped(terms.typedValue);
}

/** Shape stored at Pledge.metadata.descriptorAck. */
export interface DescriptorAck {
  statement: string;
  descriptor: string;
  typed: string;
  acknowledgedAt: string;
  ip: string | null;
  userAgent: string | null;
  /** Which payment surface it was given on. */
  surface: string;
  /** Which processor's descriptor was acknowledged. Absent on older records (Divinity Payments). */
  processor?: string;
}

export function readDescriptorAck(metadata: unknown): DescriptorAck | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const ack = (metadata as Record<string, unknown>).descriptorAck;
  if (!ack || typeof ack !== "object") return null;
  const a = ack as Record<string, unknown>;
  return typeof a.acknowledgedAt === "string" && typeof a.typed === "string" ? (a as unknown as DescriptorAck) : null;
}
