import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { logger: l };
});

import { verifyWhopWebhook } from "@/lib/payments/whop/config";
import { Webhook } from "standardwebhooks";

const SECRET = "ws_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BODY = JSON.stringify({ type: "payment.succeeded", data: { id: "pay_1", metadata: { pledgeId: "p1" } } });
const NOW = 1_800_000_000_000;
const headers = (h: Record<string, string>) => ({ get: (name: string) => h[name.toLowerCase()] ?? null });

describe("verifyWhopWebhook", () => {
  it("accepts a delivery signed the way Whop's own SDK verifies it", () => {
    // Whop's SDK is configured with btoa(secret) and checks with the
    // Standard Webhooks library. Sign with that library, verify with ours.
    const wh = new Webhook(Buffer.from(SECRET, "utf8").toString("base64"));
    const when = new Date(NOW);
    const signature = wh.sign("msg_1", when, BODY);
    const check = verifyWhopWebhook(
      BODY,
      headers({ "webhook-id": "msg_1", "webhook-timestamp": String(Math.floor(NOW / 1000)), "webhook-signature": signature }),
      SECRET,
      NOW
    );
    expect(check).toEqual({ valid: true, scheme: "standard" });
  });

  it("accepts one good signature among several while a secret is rotated", () => {
    const ts = String(Math.floor(NOW / 1000));
    const good = createHmac("sha256", Buffer.from(SECRET, "utf8")).update(`msg_1.${ts}.${BODY}`).digest("base64");
    const check = verifyWhopWebhook(
      BODY,
      headers({ "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,AAAA v1,${good}` }),
      SECRET,
      NOW
    );
    expect(check.valid).toBe(true);
  });

  it("refuses a changed body, a wrong secret, a stale delivery and an unsigned request", () => {
    const ts = String(Math.floor(NOW / 1000));
    const sig = "v1," + createHmac("sha256", Buffer.from(SECRET, "utf8")).update(`msg_1.${ts}.${BODY}`).digest("base64");
    const h = headers({ "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": sig });

    expect(verifyWhopWebhook(BODY.replace("pay_1", "pay_2"), h, SECRET, NOW).valid).toBe(false);
    expect(verifyWhopWebhook(BODY, h, "ws_someoneelse00000000000000000000", NOW).valid).toBe(false);
    expect(verifyWhopWebhook(BODY, h, SECRET, NOW + 6 * 60 * 1000).valid).toBe(false);
    expect(verifyWhopWebhook(BODY, headers({}), SECRET, NOW)).toEqual({ valid: false, reason: "no signature headers on the request" });
    expect(verifyWhopWebhook(BODY, h, "", NOW).valid).toBe(false);
    // An empty signature must never pass.
    expect(
      verifyWhopWebhook(BODY, headers({ "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": "v1," }), SECRET, NOW).valid
    ).toBe(false);
  });

  it("still accepts the two older signature shapes", () => {
    const t = String(Math.floor(NOW / 1000));
    const timestamped = createHmac("sha256", SECRET).update(`${t}.${BODY}`).digest("hex");
    expect(verifyWhopWebhook(BODY, headers({ "x-whop-signature": `t=${t},v1=${timestamped}` }), SECRET, NOW)).toEqual({
      valid: true,
      scheme: "timestamped",
    });
    const bare = createHmac("sha256", SECRET).update(BODY).digest("hex");
    expect(verifyWhopWebhook(BODY, headers({ "whop-signature": `sha256=${bare}` }), SECRET, NOW)).toEqual({ valid: true, scheme: "legacy" });
    expect(verifyWhopWebhook(BODY, headers({ "whop-signature": "deadbeef" }), SECRET, NOW).valid).toBe(false);
  });
});
