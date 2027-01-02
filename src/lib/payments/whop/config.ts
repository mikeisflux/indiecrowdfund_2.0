import Whop from "@whop/sdk";
import { createHmac, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";

const whopConfigLogger = logger.child({ module: "whop-config" });

export interface WhopConfig {
  apiKey: string;
  planId: string;
  companyId: string;
  webhookSecret: string;
  environment: "production" | "sandbox";
}

let cachedConfig: WhopConfig | null = null;
let cacheExpiry = 0;
const CACHE_TTL = 60 * 1000; // 1 minute

export async function getWhopConfig(): Promise<WhopConfig> {
  if (cachedConfig && Date.now() < cacheExpiry) return cachedConfig;

  try {
    const settings = await db.platformSettings.findUnique({
      where: { id: "default" },
      select: { whopApiKey: true, whopPlanId: true, whopCompanyId: true, whopWebhookSecret: true, whopEnvironment: true },
    });

    // Stored bare. The SDK adds the "Bearer " scheme itself, so a key pasted
    // with the scheme in front is stripped rather than sent twice.
    const apiKey = (settings?.whopApiKey || process.env.WHOP_API_KEY || "").trim().replace(/^Bearer\s+/i, "");
    const planId = settings?.whopPlanId || process.env.WHOP_PLAN_ID || "";
    const companyId = settings?.whopCompanyId || process.env.WHOP_COMPANY_ID || "";
    const webhookSecret = settings?.whopWebhookSecret || process.env.WHOP_WEBHOOK_SECRET || "";
    const environment = (settings?.whopEnvironment || process.env.WHOP_ENVIRONMENT || "production") as "production" | "sandbox";

    if (!apiKey || !planId || !companyId) {
      throw new Error("Whop credentials not configured");
    }

    cachedConfig = { apiKey, planId, companyId, webhookSecret, environment };
    cacheExpiry = Date.now() + CACHE_TTL;
    return cachedConfig;
  } catch (error) {
    whopConfigLogger.error({ err: String(error) }, "Failed to load Whop config");
    throw error;
  }
}

/** Returns an initialized Whop SDK client using the stored API key */
export async function getWhopClient(): Promise<InstanceType<typeof Whop>> {
  const config = await getWhopConfig();
  // The SDK sends `Authorization: Bearer <apiKey>`. This used to pass
  // `Bearer <key>` as the key, which went out as "Bearer Bearer <key>" and
  // was rejected: every call made through this helper (refunds) failed
  // while checkout, which builds its own client, worked.
  return new Whop({ apiKey: config.apiKey });
}

export function invalidateWhopConfigCache() {
  cachedConfig = null;
  cacheExpiry = 0;
}

export type WhopWebhookCheck =
  | { valid: true; scheme: "standard" | "timestamped" | "legacy" }
  | { valid: false; reason: string };

const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

/**
 * The byte strings a Whop webhook secret may stand for. Whop signs with the
 * secret's own text as the key (its SDK is told `btoa(secret)`, which the
 * Standard Webhooks library decodes straight back to that text). A secret
 * that is itself base64 (`whsec_…`) is accepted too.
 */
function webhookKeys(secret: string): Buffer[] {
  const keys = [Buffer.from(secret, "utf8")];
  const bare = secret.replace(/^(whsec_|ws_)/, "");
  if (/^[A-Za-z0-9+/=_-]+$/.test(bare)) {
    const decoded = Buffer.from(bare, "base64");
    if (decoded.length >= 16) keys.push(decoded);
  }
  return keys;
}

/**
 * Is this request really from Whop?
 *
 * Whop signs webhooks the Standard Webhooks way: `webhook-id`,
 * `webhook-timestamp` and `webhook-signature` headers, the signature being
 * base64 HMAC-SHA256 of `${id}.${timestamp}.${body}` and written
 * `v1,<signature>` (several, space separated, while a secret is rotated).
 * This handler used to look only for a hex signature in `whop-signature`,
 * which Whop does not send, so every delivery was refused and Whop switched
 * the webhook off. The two older shapes are still accepted.
 */
export function verifyWhopWebhook(
  body: string,
  headers: { get(name: string): string | null },
  secret: string,
  nowMs: number = Date.now()
): WhopWebhookCheck {
  if (!secret) return { valid: false, reason: "no webhook secret is saved" };
  const keys = webhookKeys(secret);
  const fresh = (ts: string) => {
    const seconds = Number(ts);
    return Number.isFinite(seconds) && Math.abs(nowMs / 1000 - seconds) <= WEBHOOK_TOLERANCE_SECONDS;
  };

  const id = headers.get("webhook-id");
  const timestamp = headers.get("webhook-timestamp");
  const standard = headers.get("webhook-signature");
  if (id && timestamp && standard) {
    if (!fresh(timestamp)) return { valid: false, reason: "webhook-timestamp is outside the five-minute window" };
    const signed = `${id}.${timestamp}.${body}`;
    const offered = standard
      .split(/\s+/)
      .map((part) => part.split(","))
      .filter(([version, value]) => version === "v1" && !!value)
      .map(([, value]) => Buffer.from(value, "base64"));
    for (const key of keys) {
      const expected = createHmac("sha256", key).update(signed).digest();
      if (offered.some((o) => sameBytes(o, expected))) return { valid: true, scheme: "standard" };
    }
    return { valid: false, reason: "webhook-signature does not match the saved secret" };
  }

  const legacy = headers.get("whop-signature") || headers.get("x-whop-signature");
  if (legacy) {
    // `t=<seconds>,v1=<hex>` over `${t}.${body}`.
    const parts = Object.fromEntries(
      legacy.split(",").map((kv) => {
        const i = kv.indexOf("=");
        return i === -1 ? [kv.trim(), ""] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
      })
    ) as Record<string, string>;
    if (parts.t && parts.v1) {
      if (!fresh(parts.t)) return { valid: false, reason: "signature timestamp is outside the five-minute window" };
      const offered = Buffer.from(parts.v1, "hex");
      for (const key of keys) {
        if (sameBytes(offered, createHmac("sha256", key).update(`${parts.t}.${body}`).digest())) {
          return { valid: true, scheme: "timestamped" };
        }
      }
      return { valid: false, reason: "whop-signature does not match the saved secret" };
    }
    // A bare hex HMAC of the body.
    const offered = Buffer.from(legacy.startsWith("sha256=") ? legacy.slice(7) : legacy, "hex");
    for (const key of keys) {
      if (sameBytes(offered, createHmac("sha256", key).update(body).digest())) return { valid: true, scheme: "legacy" };
    }
    return { valid: false, reason: "whop-signature does not match the saved secret" };
  }

  return { valid: false, reason: "no signature headers on the request" };
}
