import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { refundPledgeMoney, supportsPledgeRefund } from "@/lib/payments/refund-pledge";
import { getPayPalConfig, getPayPalAccessToken } from "@/lib/payments/paypal";
import { notifyRefundRequestDecision } from "@/lib/notifications/pledge-notifications";
import {
  isCampaignClosedForRefunds,
  CARD_ACKNOWLEDGEMENT_REQUIRED_MESSAGE,
} from "@/lib/payments/refund-policy";
import { startCreatorFundedRefund } from "@/lib/payments/creator-funded-refund";

const refundRequestLogger = logger.child({ module: "creator-refund-request" });

export const dynamic = "force-dynamic";

// PATCH /api/creator/refund-requests/[requestId]
// Body: { action: "approve" | "deny", creatorNote?: string }
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ requestId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { requestId } = await params;
    const body = await req.json();
    const { action, creatorNote } = body as { action: "approve" | "deny"; creatorNote?: string; acknowledgeCardCharge?: boolean };

    if (creatorNote && creatorNote.length > 1000) {
      return NextResponse.json({ error: "Creator note must be 1000 characters or less" }, { status: 400 });
    }

    if (!["approve", "deny"].includes(action)) {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    // Fetch the refund request with pledge and project
    const refundRequest = await db.refundRequest.findUnique({
      where: { id: requestId },
      include: {
        project: {
          select: {
            id: true,
            creatorId: true,
            title: true,
            paymentProcessor: true,
            status: true,
            endDate: true,
          },
        },
        pledge: {
          select: {
            id: true,
            amount: true,
            status: true,
            rewardId: true,
            paymentProcessor: true,
            stripePaymentIntentId: true,
            divinityCoinPaymentId: true,
            paypalOrderId: true,
            paypalAuthorizationId: true,
            chargedImmediately: true,
            whopPaymentId: true,
            confirmationEmailSent: true,
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });

    if (!refundRequest) {
      return NextResponse.json({ error: "Refund request not found" }, { status: 404 });
    }

    // Verify the requester is the project creator or an accepted collaborator
    const isOwner = refundRequest.project.creatorId === session.user.id;
    if (!isOwner) {
      const collab = await db.projectCollaborator.findFirst({
        where: { projectId: refundRequest.projectId, userId: session.user.id, status: "ACCEPTED" },
      });
      if (!collab) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
      }
    }

    if (refundRequest.status !== "PENDING") {
      return NextResponse.json(
        { error: `This request has already been ${refundRequest.status.toLowerCase()}.` },
        { status: 400 }
      );
    }

    if (action === "deny") {
      // Atomic update — only succeeds if still PENDING, prevents double-processing
      const denyResult = await db.refundRequest.updateMany({
        where: { id: requestId, status: "PENDING" },
        data: {
          status: "DENIED",
          creatorNote: creatorNote || null,
          processedAt: new Date(),
        },
      });
      if (denyResult.count === 0) {
        return NextResponse.json(
          { error: "This request has already been processed. Please refresh and try again." },
          { status: 409 }
        );
      }

      // Fire-and-forget notification to backer
      notifyRefundRequestDecision(refundRequest.pledge.id, "denied", creatorNote || null).catch(() => {});

      return NextResponse.json({ success: true, message: "Refund request denied." });
    }

    // action === "approve" — process the actual refund
    const pledge = refundRequest.pledge;
    const processor = pledge.paymentProcessor;

    if (pledge.status === "REFUNDED") {
      // Already refunded — just mark the request approved
      await db.refundRequest.update({
        where: { id: requestId },
        data: { status: "APPROVED", creatorNote: creatorNote || null, processedAt: new Date() },
      });
      return NextResponse.json({ success: true, message: "Refund request approved (pledge was already refunded)." });
    }

    if (pledge.status !== "COMPLETED") {
      return NextResponse.json(
        { error: "This pledge is not in a refundable state." },
        { status: 400 }
      );
    }

    // Refund window. While the campaign runs the refund comes out of
    // campaign funds (below). After it closes the money is settled to the
    // creator, so approving funds the refund from their chargeback
    // protection card: charged first, backer refunded second. The creator
    // must have acknowledged the card charge in the dialog. The request is
    // only marked APPROVED once the money has actually moved.
    if (isCampaignClosedForRefunds(refundRequest.project)) {
      if (body.acknowledgeCardCharge !== true) {
        return NextResponse.json(
          { error: CARD_ACKNOWLEDGEMENT_REQUIRED_MESSAGE, code: "ACKNOWLEDGEMENT_REQUIRED" },
          { status: 400 }
        );
      }
      const outcome = await startCreatorFundedRefund({
        pledgeId: pledge.id,
        actorId: session.user.id,
        amount: null,
        reason: refundRequest.reason,
        notifyBacker: true,
        refundRequestId: requestId,
      });
      if (!outcome.ok) {
        return NextResponse.json(
          { error: outcome.error, code: outcome.code, refundRecordId: outcome.recordId ?? null },
          { status: outcome.httpStatus }
        );
      }
      await db.refundRequest.updateMany({
        where: { id: requestId, status: "PENDING" },
        data: { status: "APPROVED", creatorNote: creatorNote || null, processedAt: new Date() },
      });
      notifyRefundRequestDecision(pledge.id, "approved", creatorNote || null).catch(() => {});
      refundRequestLogger.info({ requestId, pledgeId: pledge.id, recordId: outcome.recordId }, "Refund request approved; funded from creator's card");
      return NextResponse.json({
        success: true,
        message: `Refund of $${outcome.amount.toFixed(2)} sent${outcome.cardLabel ? ` — charged to ${outcome.cardLabel}` : ""}.`,
        fundedByCard: !!outcome.cardLabel,
      });
    }

    // Atomic guard — claim the request BEFORE calling any payment API to prevent double-refunds
    const claimResult = await db.refundRequest.updateMany({
      where: { id: requestId, status: "PENDING" },
      data: { status: "APPROVED", creatorNote: creatorNote || null, processedAt: new Date() },
    });
    if (claimResult.count === 0) {
      return NextResponse.json({ success: true, message: "Refund request was already processed." });
    }

    // Process the refund per processor
    try {
      if (supportsPledgeRefund(processor)) {
        // Every charge that paid for the order, on whichever processor took
        // it: the checkout plus any add-on or balance payments (which are
        // Whop payments once new payments are routed there, even on a
        // Divinity Payments pledge).
        const refund = await refundPledgeMoney({
          pledge,
          amountCents: Math.round(Number(pledge.amount) * 100),
          reason: refundRequest.reason,
          requestedBy: "creator",
          purpose: "refund-request",
          description: `Refund for approved refund request on pledge ${pledge.id}`,
          ledgerMetadata: { refundRequestId: requestId, projectId: pledge.projectId, source: "refund_request" },
        });
        if (!refund.success) {
          // Nothing moved and the processor gave a clear no: release the
          // request so the creator can try again. If money moved, or the
          // outcome is unknown, it stays claimed and needs a person.
          if (refund.refundedCents === 0 && !refund.uncertain) {
            await db.refundRequest.update({ where: { id: requestId }, data: { status: "PENDING", processedAt: null } });
          } else {
            refundRequestLogger.error(
              { pledgeId: pledge.id, requestId, refundedCents: refund.refundedCents, parts: refund.parts, err: refund.error },
              "Refund request only partly refunded or outcome unknown; left approved for manual follow-up"
            );
          }
          return NextResponse.json(
            { error: refund.error || "Refund failed.", uncertain: !!refund.uncertain },
            { status: refund.uncertain ? 409 : 400 }
          );
        }
      } else if (processor === "PAYPAL") {
        const ppConfig = await getPayPalConfig();
        const ppToken = await getPayPalAccessToken();

        if (pledge.paypalAuthorizationId && !pledge.chargedImmediately) {
          // Void authorization (not yet captured)
          const voidRes = await fetch(
            `${ppConfig.baseUrl}/v2/payments/authorizations/${pledge.paypalAuthorizationId}/void`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${ppToken}`,
                "Content-Type": "application/json",
                "PayPal-Request-Id": `void_creator_${pledge.id}`,
              },
            }
          );
          if (!voidRes.ok && voidRes.status !== 422) {
            const errBody = await voidRes.text();
            refundRequestLogger.error({ pledgeId: pledge.id, err: errBody }, "PayPal void failed");
            return NextResponse.json({ error: "Failed to void PayPal authorization." }, { status: 502 });
          }
        } else if (pledge.paypalOrderId) {
          const orderRes = await fetch(`${ppConfig.baseUrl}/v2/checkout/orders/${pledge.paypalOrderId}`, {
            headers: { Authorization: `Bearer ${ppToken}` },
          });
          if (!orderRes.ok) {
            return NextResponse.json({ error: "Failed to fetch PayPal order." }, { status: 502 });
          }
          const orderData = await orderRes.json();
          const captureId = orderData?.purchase_units?.[0]?.payments?.captures?.[0]?.id as string | undefined;
          if (!captureId) {
            return NextResponse.json({ error: "PayPal capture not found." }, { status: 400 });
          }
          const refundRes = await fetch(`${ppConfig.baseUrl}/v2/payments/captures/${captureId}/refund`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${ppToken}`,
              "Content-Type": "application/json",
              "PayPal-Request-Id": `refund_creator_${pledge.id}`,
            },
            body: JSON.stringify({ note_to_payer: refundRequest.reason }),
          });
          if (!refundRes.ok) {
            const errBody = await refundRes.text();
            refundRequestLogger.error({ pledgeId: pledge.id, err: errBody }, "PayPal refund failed");
            return NextResponse.json({ error: "Failed to process PayPal refund." }, { status: 502 });
          }
        } else {
          return NextResponse.json({ error: "No PayPal payment found to refund." }, { status: 400 });
        }
      }
    } catch (refundError) {
      refundRequestLogger.error({ err: String(refundError), pledgeId: pledge.id }, "Refund processing error");
      // Revert the claim so the creator can retry
      await db.refundRequest.update({
        where: { id: requestId },
        data: { status: "PENDING", processedAt: null },
      });
      return NextResponse.json({ error: "Failed to process refund. Please try again." }, { status: 500 });
    }

    // Update pledge and project stats inside a transaction with a
    // CAS on status: COMPLETED → REFUNDED. Without this CAS, two
    // concurrent approvals of the same refund request — or a race
    // between this code path and a provider webhook that also
    // processed the refund — would both reach this code block and
    // both decrement project stats.
    let wonCas = false;
    await db.$transaction(async (tx) => {
      const refundCas = await tx.pledge.updateMany({
        where: { id: pledge.id, status: "COMPLETED", deletedAt: null },
        data: { status: "REFUNDED", lastFailureReason: `Refund approved by creator: ${refundRequest.reason}` },
      });

      if (refundCas.count === 0) return;
      wonCas = true;

      if (pledge.confirmationEmailSent) {
        await tx.project.update({
          where: { id: refundRequest.projectId },
          data: {
            backerCount: { decrement: 1 },
            currentAmount: { decrement: Number(pledge.amount) },
          },
        });
      }
    });

    // Restore reward slot only if we actually flipped the status
    // (and pledge was counted in stats to begin with)
    if (wonCas && pledge.confirmationEmailSent && pledge.rewardId) {
      await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${pledge.rewardId}`;
    }

    // Fire-and-forget notification to backer
    notifyRefundRequestDecision(pledge.id, "approved", creatorNote || null).catch(() => {});

    refundRequestLogger.info({ requestId, pledgeId: pledge.id }, "Refund request approved and processed");
    return NextResponse.json({ success: true, message: "Refund approved and processed successfully." });
  } catch (error) {
    refundRequestLogger.error({ err: formatError(error) }, "Error processing refund request");
    return NextResponse.json({ error: "Failed to process refund request" }, { status: 500 });
  }
}
