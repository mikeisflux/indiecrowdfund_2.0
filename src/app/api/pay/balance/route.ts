import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const payBalanceLogger = logger.child({ module: "pay-balance" });
import { db } from "@/lib/db";
import { getDivinityCoinConfig } from "@/lib/payments/divinitycoin";
import { createWhopUpcharge } from "@/lib/payments/whop/upcharge";
import { currentBalanceDue } from "@/lib/indiekit/balance-request";
import { upchargeProcessorFor } from "@/lib/payments/processor-policy";

// GET - Fetch balance payment details by token
export async function GET(req: NextRequest) {
  try {
    const token = req.nextUrl.searchParams.get("token");
    if (!token) {
      return NextResponse.json({ error: "Missing token" }, { status: 400 });
    }

    // Find pledge with this payment token
    const pledges = await db.pledge.findMany({
      where: {
        status: "COMPLETED",
        deletedAt: null,
        metadata: {
          path: ["balancePaymentToken"],
          equals: token,
        },
      },
      include: {
        user: { select: { name: true, email: true } },
        project: {
          select: {
            id: true,
            title: true,
            slug: true,
            paymentProcessor: true,
            creatorId: true,
          },
        },
        reward: { select: { title: true, amount: true } },
        addons: {
          include: { addon: { select: { title: true, amount: true } } },
        },
      },
    });

    if (pledges.length === 0) {
      return NextResponse.json({ error: "Invalid or expired payment link" }, { status: 404 });
    }

    if (pledges.length > 1) {
      payBalanceLogger.error({ pledgeCount: pledges.length }, "Duplicate balance payment tokens found");
      return NextResponse.json({ error: "Invalid payment link" }, { status: 400 });
    }

    const pledge = pledges[0];
    const meta = (pledge.metadata as Record<string, unknown>) || {};

    // Check token expiry — reject tokens without an expiry (should always be set)
    const expiryStr = meta.balancePaymentTokenExpiry as string | undefined;
    if (!expiryStr || new Date(expiryStr) < new Date()) {
      return NextResponse.json({ error: "This payment link has expired" }, { status: 410 });
    }

    // Check if already paid
    if (meta.balancePaymentCompletedAt) {
      return NextResponse.json({ error: "This balance has already been paid" }, { status: 410 });
    }

    // What is owed right now, worked out the same way as everywhere else
    // (creator-set balance first, otherwise the order's line items against
    // what was paid). This used to trust metadata.balanceDueAmount, the
    // figure snapshotted when the email went out, so a link kept asking for
    // money after the order had been corrected.
    const pledgeTotal = Number(pledge.amount);
    const balanceDue = currentBalanceDue(pledge);

    if (balanceDue <= 0) {
      return NextResponse.json(
        {
          error: "Nothing is owed on this order. It is paid in full, so you can ignore the balance email. No payment was taken.",
          nothingOwed: true,
          projectTitle: pledge.project.title,
        },
        { status: 400 }
      );
    }

    // Why the balance exists, when the creator said (a shipping charge set
    // in IndieKit stores a reason and line items); the page words itself
    // accordingly instead of "your order has been updated".
    const breakdownRaw = Array.isArray(meta.balanceDueBreakdown) ? (meta.balanceDueBreakdown as { label?: unknown; amount?: unknown }[]) : [];
    const breakdown = breakdownRaw
      .filter((l) => typeof l?.label === "string" && Number.isFinite(Number(l?.amount)))
      .map((l) => ({ label: String(l.label), amount: Number(l.amount) }));

    return NextResponse.json({
      pledgeId: pledge.id,
      projectTitle: pledge.project.title,
      projectSlug: pledge.project.slug,
      backerName: pledge.user.name || "Backer",
      // The processor this balance will be PAID through (routing policy),
      // which is not necessarily the one the order was placed on.
      paymentProcessor: await upchargeProcessorFor(pledge.project.paymentProcessor),
      reason: typeof meta.balanceDueReason === "string" ? meta.balanceDueReason : null,
      breakdown,
      balanceDue,
      reward: pledge.reward ? { title: pledge.reward.title, amount: Number(pledge.reward.amount) } : null,
      addons: pledge.addons.map((a: { addon: { title: string; amount: unknown }; quantity: number }) => ({
        title: a.addon.title,
        quantity: a.quantity,
        amount: Number(a.addon.amount),
      })),
      shippingAmount: Number(pledge.shippingAmount),
      originalAmount: pledgeTotal,
    });
  } catch (error) {
    payBalanceLogger.error({ err: formatError(error) }, "Error fetching balance details:");
    return NextResponse.json({ error: "Failed to load payment details" }, { status: 500 });
  }
}

// POST - Create a payment intent for the balance
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { token } = body;

    if (!token) {
      return NextResponse.json({ error: "Missing token" }, { status: 400 });
    }

    // Find pledge with this payment token
    const pledges = await db.pledge.findMany({
      where: {
        status: "COMPLETED",
        deletedAt: null,
        metadata: {
          path: ["balancePaymentToken"],
          equals: token,
        },
      },
      include: {
        // Loaded so the balance is capped by the order's real line items.
        reward: { select: { amount: true } },
        addons: { select: { amount: true } },
        project: {
          select: {
            id: true,
            paymentProcessor: true,
            creatorId: true,
          },
        },
        user: { select: { id: true, email: true, name: true } },
      },
    });

    if (pledges.length === 0) {
      return NextResponse.json({ error: "Invalid or expired payment link" }, { status: 404 });
    }

    if (pledges.length > 1) {
      payBalanceLogger.error({ pledgeCount: pledges.length }, "Duplicate balance payment tokens found");
      return NextResponse.json({ error: "Invalid payment link" }, { status: 400 });
    }

    const pledge = pledges[0];
    const meta = (pledge.metadata as Record<string, unknown>) || {};

    // Check token expiry — reject tokens without an expiry (should always be set)
    const expiryStr = meta.balancePaymentTokenExpiry as string | undefined;
    if (!expiryStr || new Date(expiryStr) < new Date()) {
      return NextResponse.json({ error: "Payment link expired" }, { status: 410 });
    }

    // Check if already paid
    if (meta.balancePaymentCompletedAt) {
      return NextResponse.json({ error: "Balance already paid" }, { status: 410 });
    }

    // Same live calculation the GET shows; never charge a stale snapshot.
    const balanceDue = currentBalanceDue(pledge);

    if (balanceDue <= 0) {
      return NextResponse.json({ error: "Nothing is owed on this order. It is paid in full." }, { status: 400 });
    }

    // New money: the routing policy picks the processor.
    const balanceProcessor = await upchargeProcessorFor(pledge.project.paymentProcessor);

    if (balanceProcessor === "DIVINITYCOIN") {
      // For DivinityCoin, create payment through their API
      let dcConfig;
      try {
        dcConfig = await getDivinityCoinConfig();
      } catch {
        return NextResponse.json({ error: "DivinityCoin not configured" }, { status: 500 });
      }

      const amountInCents = Math.round(balanceDue * 100);

      // DC's create-payment-intent requires a unique purchaseId per intent (it
      // uses it as the idempotency key). Reusing the pledgeId fails because
      // DC already has an intent for the original pledge charge. Derive a
      // per-balance purchaseId from the token so repeated clicks on the same
      // payment link are idempotent, but separate from the original pledge.
      const balancePurchaseId = `balance_${token.substring(0, 24)}`;

      // DC's create-payment-intent expects amount/platformUserId/email/pledgeId/
      // projectId at the TOP level (not nested in metadata). Match the
      // marketplace payload shape — projectId/purchaseId/type/statement_descriptor
      // all top-level. Use type "pledge" since DC recognizes that (vs the
      // custom "balance_payment" it didn't accept).
      const dcResponse = await fetch(`${dcConfig.baseUrl}?action=create-payment-intent`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${dcConfig.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: amountInCents,
          currency: "usd",
          platformUserId: pledge.user.id,
          email: pledge.user.email || "",
          name: pledge.user.name || "",
          pledgeId: pledge.id,
          projectId: pledge.project.id,
          purchaseId: balancePurchaseId,
          type: "pledge",
          statement_descriptor: "INDIECROWDFUND",
          metadata: {
            balancePaymentToken: token,
            balancePayment: true,
            originalPledgeId: pledge.id,
          },
        }),
      });

      if (!dcResponse.ok) {
        const errorText = await dcResponse.text();
        payBalanceLogger.error(
          {
            err: errorText,
            status: dcResponse.status,
            requestBody: {
              amount: amountInCents,
              pledgeId: pledge.id,
              projectId: pledge.project.id,
              purchaseId: balancePurchaseId,
              type: "pledge",
            },
          },
          "[Balance DC] API error:"
        );
        return NextResponse.json({ error: "Payment processing failed" }, { status: 500 });
      }

      const dcData = await dcResponse.json();
      // DC answers create-payment-intent with `paymentIntentId` (see
      // add-items). This read `paymentId`, which does not exist, so the
      // intent was never stored, the confirm step had nothing to verify,
      // and every shipping payment made through this page went
      // unrecorded while Stripe showed it succeeded.
      const intentId: string | null =
        (typeof dcData.paymentIntentId === "string" && dcData.paymentIntentId) ||
        (typeof dcData.paymentId === "string" && dcData.paymentId) ||
        null;
      if (!intentId || !dcData.clientSecret) {
        payBalanceLogger.error({ pledgeId: pledge.id, keys: Object.keys(dcData || {}) }, "[Balance DC] create-payment-intent response missing intent id or client secret");
        return NextResponse.json({ error: "Payment processing failed" }, { status: 502 });
      }

      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Pledge" WHERE id = ${pledge.id} FOR UPDATE`;
        const fresh = await tx.pledge.findUnique({
          where: { id: pledge.id },
          select: { metadata: true },
        });
        const freshMeta = (fresh?.metadata as Record<string, unknown>) || {};
        await tx.pledge.update({
          where: { id: pledge.id },
          data: {
            metadata: {
              ...freshMeta,
              balanceDivinityCoinPaymentId: intentId,
              balancePaymentAttemptAt: new Date().toISOString(),
            },
          },
        });
      });

      return NextResponse.json({
        clientSecret: dcData.clientSecret,
        publishableKey: dcData.publishableKey,
        paymentProcessor: "DIVINITYCOIN",
        amount: balanceDue,
        divinityCoinPaymentId: intentId,
      });
    }

    if (balanceProcessor === "WHOP") {
      // Same path the survey add-on upcharge uses: a one-time Whop checkout
      // configuration tagged as an upcharge on this pledge. The page mounts
      // Whop's embed with it; /confirm verifies the payment via Whop's API.
      const metaReason = typeof meta.balanceDueReason === "string" ? meta.balanceDueReason : null;
      const { sessionId, planId, environment } = await createWhopUpcharge({
        pledgeId: pledge.id,
        projectId: pledge.project.id,
        userId: pledge.user.id,
        amount: balanceDue,
        description: metaReason === "shipping" ? "Shipping for your order" : "Balance due on your order",
      });

      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "Pledge" WHERE id = ${pledge.id} FOR UPDATE`;
        const fresh = await tx.pledge.findUnique({ where: { id: pledge.id }, select: { metadata: true } });
        const freshMeta = (fresh?.metadata as Record<string, unknown>) || {};
        await tx.pledge.update({
          where: { id: pledge.id },
          // balanceWhopAmount lets the confirm step record what this Whop
          // payment was for, so a later refund can find it.
          data: { metadata: { ...freshMeta, balanceWhopCheckoutId: sessionId, balanceWhopAmount: balanceDue } },
        });
      });

      return NextResponse.json({
        paymentProcessor: "WHOP",
        sessionId,
        planId,
        environment,
        pledgeId: pledge.id,
        amount: balanceDue,
      });
    }

    payBalanceLogger.warn({ pledgeId: pledge.id, processor: pledge.project.paymentProcessor }, "[Balance] campaign processor cannot take a balance payment");
    return NextResponse.json(
      { error: `This campaign ran on ${pledge.project.paymentProcessor || "a processor"} that can no longer take new payments. Please contact the creator.` },
      { status: 400 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    payBalanceLogger.error({ err: `${message}: ${error}` }, "Error creating balance payment:");
    return NextResponse.json({ error: `Failed to create payment: ${message}` }, { status: 500 });
  }
}
