import { describe, it, expect, vi, beforeEach } from "vitest";

// ---- an in-memory pledge table, just enough for the charge lifecycle ----
type Row = Record<string, unknown>;
let pledges: Row[] = [];
const projectUpdates: Row[] = [];
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => (v === undefined ? true : row[k] === v));

vi.mock("@/lib/db", () => ({
  db: {
    pledge: {
      findFirst: async ({ where }: { where: Row }) => {
        const row = pledges.find((p) => matches(p, where));
        return row ? { ...row } : null;
      },
      findUnique: async ({ where }: { where: Row }) => {
        const row = pledges.find((p) => matches(p, where));
        return row ? { ...row } : null;
      },
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const hit = pledges.filter((p) => matches(p, where));
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      },
    },
    project: {
      update: async (args: Row) => {
        projectUpdates.push(args);
        return {};
      },
    },
    pledgeAddon: { findMany: async () => [] },
    user: { findUnique: async () => ({ email: "backer@example.com", name: "Backer", deletedAt: null }) },
    $executeRaw: async () => 0,
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {} }) } }));

const create = vi.fn();
const retrieve = vi.fn();
let listed: Row[] = [];
vi.mock("../whop/config", () => ({
  getWhopConfig: async () => ({ companyId: "biz_1" }),
  getWhopClient: async () => ({
    payments: {
      create: (...a: unknown[]) => create(...a),
      retrieve: (...a: unknown[]) => retrieve(...a),
      list: () => ({
        async *[Symbol.asyncIterator]() {
          for (const p of listed) yield p;
        },
      }),
    },
  }),
}));
const unwind = vi.fn();
vi.mock("@/lib/payments/unwind-counted-pledge", () => ({ unwindCountedPledge: (...a: unknown[]) => unwind(...a) }));
const declineEmail = vi.fn();
vi.mock("@/lib/notifications/email-templates", () => ({
  sendPledgeChargeFailedEmail: (...a: unknown[]) => declineEmail(...a),
}));

import {
  applyWhopCardUpdate,
  canReplaceWhopCard,
  chargeWhopSavedPledge,
  completeWhopSavedPledge,
  settleWhopPendingCharge,
} from "../whop/charge-pledge";
import { savedCardFromSetupIntent } from "../whop/saved-cards";

const basePledge = (over: Row = {}): Row => ({
  id: "pl_1",
  userId: "u_1",
  projectId: "pr_1",
  rewardId: "rw_1",
  amount: 25,
  status: "PENDING",
  paymentProcessor: "WHOP",
  chargedImmediately: false,
  retryCount: 0,
  nextRetryAt: null,
  lastFailureReason: null,
  metadata: {},
  confirmationEmailSent: true,
  whopPaymentMethodId: "payt_1",
  whopMemberId: "mber_1",
  whopPaymentId: null,
  deletedAt: null,
  project: { title: "Test Campaign" },
  ...over,
});
const pledge = () => pledges[0];
const opts = { autoRetry: true, source: "test" };

beforeEach(() => {
  pledges = [basePledge()];
  projectUpdates.length = 0;
  listed = [];
  create.mockReset();
  retrieve.mockReset();
  unwind.mockReset();
  declineEmail.mockReset();
});

describe("chargeWhopSavedPledge", () => {
  it("completes the pledge when Whop takes the money", async () => {
    create.mockResolvedValue({ id: "pay_1", status: "paid", substatus: "succeeded" });
    const r = await chargeWhopSavedPledge("pl_1", opts);
    expect(r).toEqual({ outcome: "paid", paymentId: "pay_1" });
    expect(pledge().status).toBe("COMPLETED");
    expect(pledge().whopPaymentId).toBe("pay_1");
    // The charge names the pledge, which is how a lost answer is recovered.
    expect(create.mock.calls[0][0].metadata).toMatchObject({ pledgeId: "pl_1", type: "pledge_charge" });
    expect(create.mock.calls[0][0].plan.initial_price).toBe(25);
  });

  it("keeps the pledge alive after a decline and schedules a retry", async () => {
    create.mockResolvedValue({ id: "pay_1", status: "open", substatus: "failed", failure_message: "Insufficient funds" });
    const r = await chargeWhopSavedPledge("pl_1", opts);
    expect(r).toMatchObject({ outcome: "declined", terminal: false });
    expect(pledge().status).toBe("PENDING");
    expect(pledge().chargedImmediately).toBe(false);
    expect(pledge().retryCount).toBe(1);
    expect(pledge().nextRetryAt).toBeInstanceOf(Date);
    expect(pledge().lastFailureReason).toBe("Insufficient funds");
    expect(pledge().whopPaymentId).toBeNull();
    expect(unwind).not.toHaveBeenCalled();
    // The backer is told once, on the first decline.
    expect(declineEmail).toHaveBeenCalledTimes(1);
  });

  it("fails the pledge and takes it out of the totals when the creator turned retries off", async () => {
    create.mockResolvedValue({ id: "pay_1", status: "open", substatus: "failed", failure_message: "Card declined" });
    const r = await chargeWhopSavedPledge("pl_1", { autoRetry: false, source: "test" });
    expect(r).toMatchObject({ outcome: "declined", terminal: true });
    expect(pledge().status).toBe("FAILED");
    expect(unwind).toHaveBeenCalledTimes(1);
  });

  it("fails the pledge after the last retry", async () => {
    pledges = [basePledge({ retryCount: 4 })];
    create.mockResolvedValue({ id: "pay_1", status: "open", substatus: "failed", failure_message: "Card declined" });
    const r = await chargeWhopSavedPledge("pl_1", opts);
    expect(r).toMatchObject({ outcome: "declined", terminal: true });
    expect(pledge().status).toBe("FAILED");
    expect(String(pledge().lastFailureReason)).toContain("after 5 attempts");
  });

  it("does not use up a retry for a charge the backer asked for (Order Lock)", async () => {
    create.mockResolvedValue({ id: "pay_1", status: "open", substatus: "failed", failure_message: "Card declined" });
    await chargeWhopSavedPledge("pl_1", { autoRetry: false, countRetry: false, source: "order-lock" });
    expect(pledge().status).toBe("PENDING");
    expect(pledge().retryCount).toBe(0);
    expect(pledge().nextRetryAt).toBeNull();
    expect(declineEmail).not.toHaveBeenCalled();
  });

  it("never fails a pledge when Whop gives no answer", async () => {
    create.mockRejectedValue(Object.assign(new Error("socket hang up"), { status: undefined }));
    const r = await chargeWhopSavedPledge("pl_1", { autoRetry: false, source: "test" });
    expect(r.outcome).toBe("unknown");
    expect(pledge().status).toBe("PENDING");
    expect(pledge().chargedImmediately).toBe(false);
    expect((pledge().metadata as { dcCharge?: { uncertainSince?: string } }).dcCharge?.uncertainSince).toBeTruthy();
    expect(unwind).not.toHaveBeenCalled();
  });

  it("treats a configuration error as no answer, not as a decline", async () => {
    create.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const r = await chargeWhopSavedPledge("pl_1", { autoRetry: false, source: "test" });
    expect(r.outcome).toBe("unknown");
    expect(pledge().status).toBe("PENDING");
  });

  it("adopts a charge that went through instead of charging twice", async () => {
    pledges = [basePledge({ metadata: { dcCharge: { uncertainSince: new Date().toISOString() } } })];
    listed = [{ id: "pay_lost", status: "paid", substatus: "succeeded", metadata: { pledgeId: "pl_1", type: "pledge_charge" } }];
    const r = await chargeWhopSavedPledge("pl_1", opts);
    expect(r).toEqual({ outcome: "paid", paymentId: "pay_lost" });
    expect(create).not.toHaveBeenCalled();
    expect(pledge().status).toBe("COMPLETED");
    expect(pledge().whopPaymentId).toBe("pay_lost");
  });

  it("charges after an unanswered attempt only when Whop has no payment for it", async () => {
    pledges = [basePledge({ metadata: { dcCharge: { uncertainSince: new Date().toISOString() } } })];
    listed = [
      { id: "pay_other", status: "paid", metadata: { pledgeId: "pl_other", type: "pledge_charge" } },
      { id: "pay_addon", status: "paid", metadata: { pledgeId: "pl_1", type: "upcharge" } },
    ];
    create.mockResolvedValue({ id: "pay_2", status: "paid", substatus: "succeeded" });
    const r = await chargeWhopSavedPledge("pl_1", opts);
    expect(create).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ outcome: "paid", paymentId: "pay_2" });
  });

  it("lets only one worker charge", async () => {
    create.mockResolvedValue({ id: "pay_1", status: "open", substatus: "pending" });
    const first = await chargeWhopSavedPledge("pl_1", opts);
    const second = await chargeWhopSavedPledge("pl_1", opts);
    expect(first).toEqual({ outcome: "pending", paymentId: "pay_1" });
    expect(second.outcome).toBe("skipped");
    expect(create).toHaveBeenCalledTimes(1);
    // The claim is held while Whop decides.
    expect(pledge().chargedImmediately).toBe(true);
    expect(pledge().whopPaymentId).toBe("pay_1");
  });

  it("skips a pledge with no saved card", async () => {
    pledges = [basePledge({ whopPaymentMethodId: null })];
    expect((await chargeWhopSavedPledge("pl_1", opts)).outcome).toBe("skipped");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("settling a charge Whop had not decided", () => {
  beforeEach(() => {
    pledges = [basePledge({ chargedImmediately: true, whopPaymentId: "pay_1" })];
  });

  it("completes it when the payment is paid", async () => {
    retrieve.mockResolvedValue({ id: "pay_1", status: "paid" });
    expect(await settleWhopPendingCharge("pl_1", "pay_1", { autoRetry: true })).toBe("paid");
    expect(pledge().status).toBe("COMPLETED");
  });

  it("records the decline when the payment failed", async () => {
    retrieve.mockResolvedValue({ id: "pay_1", status: "open", substatus: "failed", failure_message: "Do not honor" });
    expect(await settleWhopPendingCharge("pl_1", "pay_1", { autoRetry: true })).toBe("declined");
    expect(pledge().status).toBe("PENDING");
    expect(pledge().chargedImmediately).toBe(false);
    expect(pledge().whopPaymentId).toBeNull();
    expect(pledge().lastFailureReason).toBe("Do not honor");
  });

  it("keeps waiting otherwise", async () => {
    retrieve.mockResolvedValue({ id: "pay_1", status: "open", substatus: "pending" });
    expect(await settleWhopPendingCharge("pl_1", "pay_1", { autoRetry: true })).toBe("pending");
    expect(pledge().chargedImmediately).toBe(true);
  });
});

describe("completeWhopSavedPledge", () => {
  it("is safe to call twice", async () => {
    expect(await completeWhopSavedPledge("pl_1", "pay_1", "webhook")).toBe(true);
    expect(await completeWhopSavedPledge("pl_1", "pay_1", "cron")).toBe(false);
    expect(projectUpdates).toHaveLength(0);
  });

  it("restores a pledge that had failed when its money arrives after all", async () => {
    pledges = [basePledge({ status: "FAILED" })];
    expect(await completeWhopSavedPledge("pl_1", "pay_late", "webhook")).toBe(true);
    expect(pledge().status).toBe("COMPLETED");
    // Back into the campaign totals it left when it failed.
    expect(projectUpdates).toHaveLength(1);
  });
});

describe("replacing a saved card", () => {
  const card = { setupIntentId: "si_2", paymentMethodId: "payt_2", memberId: "mber_1", cardBrand: "visa", cardLast4: "4242" };

  it("makes a pledge waiting on a retry due again", async () => {
    pledges = [basePledge({ retryCount: 2, nextRetryAt: new Date(Date.now() + 1e7), lastFailureReason: "Card declined" })];
    const r = await applyWhopCardUpdate({ pledgeId: "pl_1", card, source: "test" });
    expect(r).toEqual({ ok: true, status: "updated" });
    expect(pledge().whopPaymentMethodId).toBe("payt_2");
    expect(pledge().retryCount).toBe(0);
    expect(pledge().nextRetryAt).toBeNull();
    expect(pledge().lastFailureReason).toBeNull();
  });

  it("revives a failed pledge and counts it again", async () => {
    pledges = [basePledge({ status: "FAILED", retryCount: 5 })];
    const r = await applyWhopCardUpdate({ pledgeId: "pl_1", card, source: "test" });
    expect(r).toEqual({ ok: true, status: "revived" });
    expect(pledge().status).toBe("PENDING");
    expect(pledge().chargedImmediately).toBe(false);
    expect(projectUpdates).toHaveLength(1);
  });

  it("does nothing while a charge is in flight or after money was taken", async () => {
    pledges = [basePledge({ chargedImmediately: true })];
    expect((await applyWhopCardUpdate({ pledgeId: "pl_1", card, source: "test" })).ok).toBe(false);
    pledges = [basePledge({ status: "COMPLETED", whopPaymentId: "pay_1" })];
    expect((await applyWhopCardUpdate({ pledgeId: "pl_1", card, source: "test" })).ok).toBe(false);
    expect(pledge().whopPaymentMethodId).toBe("payt_1");
  });
});

describe("canReplaceWhopCard", () => {
  const ok = {
    paymentProcessor: "WHOP",
    status: "PENDING",
    chargedImmediately: false,
    whopPaymentMethodId: "payt_1",
    whopPaymentId: null,
    projectStatus: "LIVE",
  };
  it("allows a waiting or failed saved-card pledge on a campaign that can still collect", () => {
    expect(canReplaceWhopCard(ok)).toBe(true);
    expect(canReplaceWhopCard({ ...ok, status: "FAILED", projectStatus: "FUNDED" })).toBe(true);
  });
  it("refuses everything else", () => {
    expect(canReplaceWhopCard({ ...ok, paymentProcessor: "DIVINITYCOIN" })).toBe(false);
    expect(canReplaceWhopCard({ ...ok, whopPaymentMethodId: null })).toBe(false);
    expect(canReplaceWhopCard({ ...ok, chargedImmediately: true })).toBe(false);
    expect(canReplaceWhopCard({ ...ok, status: "COMPLETED", whopPaymentId: "pay_1" })).toBe(false);
    expect(canReplaceWhopCard({ ...ok, status: "CANCELLED" })).toBe(false);
    expect(canReplaceWhopCard({ ...ok, projectStatus: "FAILED" })).toBe(false);
  });
});

describe("savedCardFromSetupIntent", () => {
  it("returns the card only for a succeeded intent with a member and a method", () => {
    const intent = { id: "si_1", status: "succeeded", member: { id: "mber_1" }, payment_method: { id: "payt_1", card: { brand: "visa", last4: "4242" } } };
    expect(savedCardFromSetupIntent(intent)).toEqual({
      setupIntentId: "si_1",
      paymentMethodId: "payt_1",
      memberId: "mber_1",
      cardBrand: "visa",
      cardLast4: "4242",
    });
    expect(savedCardFromSetupIntent({ ...intent, status: "processing" })).toBeNull();
    expect(savedCardFromSetupIntent({ ...intent, member: null })).toBeNull();
    expect(savedCardFromSetupIntent({ ...intent, payment_method: null })).toBeNull();
    expect(savedCardFromSetupIntent(null)).toBeNull();
  });
});
