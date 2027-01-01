import { NextRequest, NextResponse } from "next/server";
import { formatError } from "@/lib/errors";
import { logger } from "@/lib/logger";

const creatorPledgesLogger = logger.child({ module: "creator-pledges" });
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { unwindCountedPledge } from "@/lib/payments/unwind-counted-pledge";
import { refundPledgeMoney, supportsPledgeRefund } from "@/lib/payments/refund-pledge";
import {
  isCampaignClosedForRefunds,
  CARD_ACKNOWLEDGEMENT_REQUIRED_MESSAGE,
} from "@/lib/payments/refund-policy";
import {
  describeRefundFunding,
  retryCreatorFundedRefund,
  startCreatorFundedRefund,
} from "@/lib/payments/creator-funded-refund";
import { sendEmail } from "@/lib/email";

const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

export const dynamic = "force-dynamic";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Helper to check if user owns the project that the pledge belongs to
async function isProjectOwnerOrCollaborator(userId: string, pledgeId: string): Promise<{ allowed: boolean; pledge: unknown }> {
  const pledge = await db.pledge.findFirst({
    where: { id: pledgeId , deletedAt: null },
    include: {
      project: {
        include: {
          creator: true,
          collaborators: {
            where: {
              OR: [
                { userId, status: "ACCEPTED" },
              ],
            },
          },
        },
      },
      user: {
        select: {
          id: true,
          name: true,
          email: true,
        },
      },
    },
    // Include payment processor fields for refund handling
  });

  if (!pledge) {
    return { allowed: false, pledge: null };
  }

  // Check if user is the project creator
  if (pledge.project.creatorId === userId) {
    return { allowed: true, pledge };
  }

  // Check if user is a collaborator
  if (pledge.project.collaborators.length > 0) {
    return { allowed: true, pledge };
  }

  return { allowed: false, pledge: null };
}

// GET - Get pledge details (creator)
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    const { allowed, pledge } = await isProjectOwnerOrCollaborator(session.user.id, pledgeId);

    if (!allowed || !pledge) {
      return NextResponse.json({ error: "Pledge not found or access denied" }, { status: 404 });
    }

    const typedPledge = pledge as {
      id: string;
      amount: number;
      status: string;
      createdAt: Date;
      projectId: string;
      paymentProcessor: "STRIPE" | "DIVINITYCOIN" | "PAYPAL" | "PAYPAL_CONNECT" | "WHOP" | "NMI";
      stripePaymentIntentId: string | null;
      stripeSetupIntentId: string | null;
      divinityCoinPaymentId: string | null;
      project: { currentAmount: number; goalAmount: number; status: string; endDate: Date | null; creator: { role: string } };
      user: { id: string; name: string | null; email: string | null };
    };

    const isFunded = Number(typedPledge.project.currentAmount) >= Number(typedPledge.project.goalAmount) || typedPledge.project.status === "FUNDED";

    // Can refund if completed and we have a way to issue the refund
    // through the original processor. Every supported processor that
    // has a backend refund implementation is listed here.
    const canRefund = typedPledge.status === "COMPLETED" && (
      !!typedPledge.stripePaymentIntentId ||
      typedPledge.paymentProcessor === "DIVINITYCOIN" ||
      typedPledge.paymentProcessor === "PAYPAL" ||
      typedPledge.paymentProcessor === "PAYPAL_CONNECT" ||
      typedPledge.paymentProcessor === "WHOP"
    );

    // After the campaign closes a refund is funded from the creator's
    // protection card. The dialog shows this before the button is pressed.
    const refundFunding = await describeRefundFunding({
      pledgeId: typedPledge.id,
      projectId: typedPledge.projectId,
      project: typedPledge.project,
      creatorRole: typedPledge.project.creator.role,
    });

    return NextResponse.json({
      pledge: {
        id: typedPledge.id,
        amount: Number(typedPledge.amount),
        status: typedPledge.status,
        createdAt: typedPledge.createdAt,
        user: typedPledge.user,
        paymentProcessor: typedPledge.paymentProcessor,
        canCancel: typedPledge.status === "PENDING",
        canRefund,
        isFunded,
        refundFunding,
      },
    });
  } catch (error) {
    creatorPledgesLogger.error({ err: formatError(error) }, "Creator get pledge error:");
    return NextResponse.json(
      { error: "Failed to fetch pledge" },
      { status: 500 }
    );
  }
}

// PATCH - Cancel or refund pledge (creator)
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    const { allowed, pledge } = await isProjectOwnerOrCollaborator(session.user.id, pledgeId);

    if (!allowed || !pledge) {
      return NextResponse.json({ error: "Pledge not found or access denied" }, { status: 404 });
    }

    const body = await req.json();
    const { action, reason, amount: refundRequestAmount } = body;
    // Refund dialog options — notifyBacker was rendered for months and
    // ignored; the email always went out.
    const notifyBacker = body.notifyBacker !== false;

    const typedPledge = pledge as {
      id: string;
      amount: number;
      status: string;
      projectId: string;
      rewardId: string | null;
      confirmationEmailSent: boolean;
      paymentProcessor: "STRIPE" | "DIVINITYCOIN" | "PAYPAL" | "WHOP";
      stripePaymentIntentId: string | null;
      stripeSetupIntentId: string | null;
      divinityCoinPaymentId: string | null;
      whopPaymentId: string | null;
      userId: string;
      metadata: unknown;
      project: {
        id: string;
        title: string;
        status: string;
        endDate: Date | null;
        currentAmount: number;
        goalAmount: number;
      };
      user: { id: string; email: string | null; name: string | null };
    };

    if (action === "cancel") {
      // Cancel a PENDING pledge (before charging)
      if (typedPledge.status !== "PENDING") {
        return NextResponse.json(
          { error: "Can only cancel pending pledges. Use refund for completed pledges." },
          { status: 400 }
        );
      }

      // Atomic CAS on status: PENDING → CANCELLED. The check at line
      // 174 above reads a stale value (from the top-of-handler fetch).
      // Between that check and this update, a webhook could have
      // charged the pledge and moved it to COMPLETED, or another
      // concurrent creator click could have already cancelled it. The
      // CAS ensures we only cancel pledges that are still PENDING,
      // and returns a helpful message if we lose the race.
      //
      const cancelCas = await db.pledge.updateMany({
        where: { id: pledgeId, status: "PENDING", deletedAt: null },
        data: {
          status: "CANCELLED",
          lastFailureReason: reason || "Cancelled by creator",
        },
      });

      if (cancelCas.count === 0) {
        return NextResponse.json(
          {
            error: "Pledge is no longer in PENDING state (may have been charged or cancelled by another request). Refresh and try again.",
          },
          { status: 409 }
        );
      }

      // Committed AoN saved-card pledges ARE counted while PENDING
      // (confirmationEmailSent is the counting invariant platform-wide).
      // The old comment here claimed PENDING pledges are never counted
      // and skipped this — leaving currentAmount/backerCount permanently
      // inflated whenever a creator cancelled a committed pledge.
      if (typedPledge.confirmationEmailSent) {
        await unwindCountedPledge({
          id: pledgeId,
          projectId: typedPledge.projectId,
          amount: typedPledge.amount,
          rewardId: typedPledge.rewardId,
          confirmationEmailSent: true,
        });
      }

      return NextResponse.json({
        success: true,
        message: "Pledge cancelled successfully",
      });
    }

    // The creator updated their card after a declined funded refund and
    // pressed Retry: run the same attempt again, nothing new is created.
    if (action === "retry_refund") {
      const recordId = typeof body.refundRecordId === "string" ? body.refundRecordId : "";
      if (!recordId) {
        return NextResponse.json({ error: "refundRecordId is required" }, { status: 400 });
      }
      const owned = await db.creatorFundedRefund.findFirst({ where: { id: recordId, pledgeId }, select: { id: true } });
      if (!owned) {
        return NextResponse.json({ error: "Refund attempt not found for this pledge" }, { status: 404 });
      }
      const outcome = await retryCreatorFundedRefund(recordId, session.user.id);
      if (!outcome.ok) {
        return NextResponse.json({ error: outcome.error, code: outcome.code, refundRecordId: outcome.recordId ?? recordId }, { status: outcome.httpStatus });
      }
      return NextResponse.json({
        success: true,
        message: `${outcome.isPartial ? "Partial refund" : "Refund"} of $${outcome.amount.toFixed(2)} sent${outcome.cardLabel ? ` — $${outcome.amount.toFixed(2)} charged to ${outcome.cardLabel}` : ""}`,
        refundedTo: "card",
        amount: outcome.amount,
        isPartialRefund: outcome.isPartial,
        fundedByCard: !!outcome.cardLabel,
        feesRetained: outcome.feesRetained,
      });
    }

    if (action === "refund") {
      // Refund a COMPLETED pledge
      if (typedPledge.status !== "COMPLETED") {
        return NextResponse.json(
          { error: "Can only refund completed pledges" },
          { status: 400 }
        );
      }

      // Refund window. While the campaign runs, the refund comes out of
      // campaign funds (below). After it closes the money has been settled
      // to the creator, so the refund is funded from their chargeback
      // protection card: charged first, backer refunded second. The creator
      // must have acknowledged the card charge in the dialog.
      if (isCampaignClosedForRefunds(typedPledge.project)) {
        if (body.acknowledgeCardCharge !== true) {
          return NextResponse.json(
            { error: CARD_ACKNOWLEDGEMENT_REQUIRED_MESSAGE, code: "ACKNOWLEDGEMENT_REQUIRED" },
            { status: 400 }
          );
        }
        const parsed = refundRequestAmount != null ? parseFloat(refundRequestAmount) : null;
        if (parsed !== null && (!isFinite(parsed) || isNaN(parsed))) {
          return NextResponse.json({ error: "Invalid refund amount" }, { status: 400 });
        }
        const outcome = await startCreatorFundedRefund({
          pledgeId,
          actorId: session.user.id,
          amount: parsed,
          reason: reason || "Refunded by creator",
          notifyBacker,
        });
        if (!outcome.ok) {
          return NextResponse.json(
            { error: outcome.error, code: outcome.code, refundRecordId: outcome.recordId ?? null },
            { status: outcome.httpStatus }
          );
        }
        return NextResponse.json({
          success: true,
          message: `${outcome.isPartial ? "Partial refund" : "Refund"} of $${outcome.amount.toFixed(2)} sent${outcome.cardLabel ? ` — $${outcome.amount.toFixed(2)} charged to ${outcome.cardLabel}` : ""}`,
          refundedTo: "card",
          amount: outcome.amount,
          isPartialRefund: outcome.isPartial,
          fundedByCard: !!outcome.cardLabel,
          feesRetained: outcome.feesRetained,
        });
      }

      // Determine refund amount: use explicit amount if provided (partial), otherwise full
      const totalPaid = Number(typedPledge.amount);
      const parsedRefundRequest = refundRequestAmount != null ? parseFloat(refundRequestAmount) : null;
      if (parsedRefundRequest !== null && (!isFinite(parsedRefundRequest) || isNaN(parsedRefundRequest))) {
        return NextResponse.json(
          { error: "Invalid refund amount" },
          { status: 400 }
        );
      }
      const refundAmount = parsedRefundRequest != null
        ? Math.min(parsedRefundRequest, totalPaid)
        : totalPaid;

      if (refundAmount <= 0) {
        return NextResponse.json(
          { error: "Refund amount must be greater than zero" },
          { status: 400 }
        );
      }

      const isPartialRefund = refundAmount < totalPaid;
      const refundAmountCents = Math.round(refundAmount * 100);

      // Handle based on payment processor
      if (supportsPledgeRefund(typedPledge.paymentProcessor)) {
        // Refund through whichever processor took each charge: the
        // checkout payment plus any add-on or balance payments (which are
        // Whop payments once new payments are routed there, even on a
        // Divinity Payments pledge).
        const processorLabel = typedPledge.paymentProcessor === "WHOP" ? "Whop" : "Divinity Payments";
        try {
          const refund = await refundPledgeMoney({
            pledge: typedPledge,
            amountCents: refundAmountCents,
            reason: reason || "Refunded by creator",
            requestedBy: "creator",
            purpose: "creator-pledge-refund",
            description: isPartialRefund
              ? `Partial refund ($${refundAmount.toFixed(2)} of $${totalPaid.toFixed(2)}) for pledge on "${typedPledge.project.title}"`
              : `Refund for pledge on "${typedPledge.project.title}"`,
            // refundPledgeMoney writes one ledger row per charge it refunds.
            ledgerMetadata: {
              creatorUserId: session.user.id,
              projectId: typedPledge.projectId,
              isPartialRefund,
              totalPaid,
            },
          });

          if (!refund.success) {
            creatorPledgesLogger.error(
              { err: String(refund.error), refundedCents: refund.refundedCents, parts: refund.parts, pledgeId },
              "[Creator Refund] processor refund failed"
            );
            return NextResponse.json(
              {
                error: refund.refundedCents > 0
                  ? `Only $${(refund.refundedCents / 100).toFixed(2)} of $${refundAmount.toFixed(2)} could be refunded. ${refund.error || ""} Contact support before trying again.`
                  : refund.error || "Refund failed",
                uncertain: !!refund.uncertain,
              },
              { status: refund.uncertain ? 409 : 400 }
            );
          }
          const whopRefundedAmount =
            refund.parts.filter((part) => part.processor === "WHOP").reduce((sum, part) => sum + part.amountCents, 0) / 100;

          // Update pledge and project in a transaction
          await db.$transaction(async (tx) => {
            if (isPartialRefund) {
              // Partial refund: keep pledge COMPLETED, don't decrement project stats
              // Log the partial refund in fulfillment activity
              await tx.fulfillmentActivity.create({
                data: {
                  projectId: typedPledge.projectId,
                  type: "REFUND_ISSUED",
                  title: "Partial Refund Issued",
                  description: `$${refundAmount.toFixed(2)} refunded to backer via ${processorLabel}. Reason: ${reason || "Order adjustment"}`,
                  pledgeId: typedPledge.id,
                  // whopAmount: how much of this came out of Whop, so each payout
                  // page deducts only its own share (see processor-split.ts).
                  metadata: { refundAmount, totalPaid, isPartialRefund: true, processor: typedPledge.paymentProcessor, whopAmount: whopRefundedAmount },
                },
              });
            } else {
              // Full refund: CAS on status COMPLETED → REFUNDED.
              // Prevents double-decrement under concurrent refund clicks
              // or races with a refund webhook.
              const refundCas = await tx.pledge.updateMany({
                where: { id: pledgeId, status: "COMPLETED", deletedAt: null },
                data: {
                  status: "REFUNDED",
                  lastFailureReason: reason || "Refunded by creator",
                },
              });

              if (refundCas.count === 0) {
                // Lost the race — throw to roll back everything in this
                // transaction (the DivinityCoinTransaction row and the
                // FulfillmentActivity row). The DC API refund itself
                // cannot be rolled back, but DC's own idempotency should
                // have caught the duplicate refund request.
                throw new Error("Pledge already refunded by concurrent request");
              }

              if (typedPledge.confirmationEmailSent) {
                await tx.project.update({
                  where: { id: typedPledge.projectId },
                  data: {
                    backerCount: { decrement: 1 },
                    currentAmount: { decrement: Number(typedPledge.amount) },
                  },
                });
              }

              await tx.fulfillmentActivity.create({
                data: {
                  projectId: typedPledge.projectId,
                  type: "REFUND_ISSUED",
                  title: "Full Refund Issued",
                  description: `$${refundAmount.toFixed(2)} refunded to backer via ${processorLabel}. Reason: ${reason || "Refunded by creator"}`,
                  pledgeId: typedPledge.id,
                  metadata: { refundAmount, totalPaid, isPartialRefund: false, processor: typedPledge.paymentProcessor, whopAmount: whopRefundedAmount },
                },
              });
            }
          });

          // Restore reward slot if full refund and pledge claimed one
          if (!isPartialRefund && typedPledge.rewardId) {
            await db.$executeRaw`UPDATE "Reward" SET "quantityClaimed" = GREATEST(0, "quantityClaimed" - 1) WHERE id = ${typedPledge.rewardId}`;
          }

          creatorPledgesLogger.info(`[Creator Refund] Processed ${isPartialRefund ? "partial" : "full"} refund ($${refundAmount.toFixed(2)}) for pledge ${pledgeId} via DC API`);

          // Send refund notification email to backer (unless the
          // creator unchecked it in the refund dialog)
          if (notifyBacker && typedPledge.user.email) {
            try {
              await sendEmail({
                to: typedPledge.user.email,
                subject: `Your refund for "${typedPledge.project.title}" has been processed`,
                html: `
                  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2 style="color: #16a34a;">Refund Processed</h2>
                    <p>Hi ${typedPledge.user.name || "there"},</p>
                    <p>Your ${isPartialRefund ? "partial " : ""}refund for <strong>${typedPledge.project.title}</strong> has been successfully processed.</p>
                    <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 16px; margin: 20px 0;">
                      <p style="margin: 0 0 8px 0;"><strong>Refund Amount:</strong> $${refundAmount.toFixed(2)}</p>
                      <p style="margin: 0;"><strong>Refunded To:</strong> Original payment method (credit/debit card)</p>
                    </div>
                    ${reason ? `<p><strong>Reason:</strong> ${escapeHtml(reason)}</p>` : ""}
                    <p>Please allow 5-10 business days for the refund to appear on your statement.</p>
                    <p style="margin-top: 20px;">
                      <a href="${APP_URL}/dashboard/backer" style="background: #0066FF; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; display: inline-block;">View Your Dashboard</a>
                    </p>
                    <p style="color: #6b7280; font-size: 14px; margin-top: 30px;">
                      If you have any questions, please contact the project creator or our support team.
                    </p>
                  </div>
                `,
                skipUnsubscribeCheck: true, // Transactional email
              });
            } catch (emailError) {
              creatorPledgesLogger.error({ err: String(emailError) }, "Failed to send refund email:");
              // Don't fail the refund if email fails
            }
          }

          return NextResponse.json({
            success: true,
            message: `${isPartialRefund ? "Partial refund" : "Refund"} processed successfully`,
            refundedTo: "card",
            amount: refundAmount,
            isPartialRefund,
          });
        } catch (divinityError) {
          creatorPledgesLogger.error({ err: String(divinityError) }, "Creator refund error:");
          return NextResponse.json(
            { error: "Failed to process the refund" },
            { status: 500 }
          );
        }
      } else {
        return NextResponse.json(
          { error: "No supported refund path for this pledge's payment processor" },
          { status: 400 }
        );
      }
    }

    return NextResponse.json({ error: "Invalid action. Use 'cancel', 'refund' or 'retry_refund'" }, { status: 400 });
  } catch (error) {
    creatorPledgesLogger.error({ err: formatError(error) }, "Creator update pledge error:");
    return NextResponse.json(
      { error: "Failed to update pledge" },
      { status: 500 }
    );
  }
}

// DELETE - Delete a CANCELLED or PENDING pledge (creator)
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ pledgeId: string }> }
) {
  // Consume request to satisfy Next.js dynamic route requirements
  void request;
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { pledgeId } = await params;
    const { allowed, pledge } = await isProjectOwnerOrCollaborator(session.user.id, pledgeId);

    if (!allowed || !pledge) {
      return NextResponse.json({ error: "Pledge not found or access denied" }, { status: 404 });
    }

    const typedPledge = pledge as {
      id: string;
      status: string;
    };

    // Only allow deleting CANCELLED or PENDING pledges
    if (typedPledge.status !== "CANCELLED" && typedPledge.status !== "PENDING") {
      return NextResponse.json(
        { error: "Can only delete cancelled or pending pledges" },
        { status: 400 }
      );
    }

    // Never hard-delete a pledge that money has touched. A PENDING pledge
    // with a saved card is a live AoN pledge the success cron will charge;
    // one with a payment reference may have a real charge behind it; a
    // committed one is in the campaign totals; and its
    // DivinityCoinTransaction rows are the audit trail for all of it.
    // Deleting any of these strands money with no record on our side.
    const evidence = await db.pledge.findFirst({
      where: { id: pledgeId, deletedAt: null },
      select: {
        confirmationEmailSent: true,
        divinityCoinPaymentMethodId: true,
        divinityCoinPaymentId: true,
        stripePaymentMethodId: true,
        whopPaymentId: true,
        whopPaymentMethodId: true,
        paypalOrderId: true,
        _count: { select: { divinityCoinTransactions: true } },
      },
    });
    if (
      evidence &&
      (evidence.confirmationEmailSent ||
        evidence.divinityCoinPaymentMethodId ||
        evidence.divinityCoinPaymentId ||
        evidence.stripePaymentMethodId ||
        evidence.whopPaymentId ||
        evidence.whopPaymentMethodId ||
        evidence.paypalOrderId ||
        evidence._count.divinityCoinTransactions > 0)
    ) {
      return NextResponse.json(
        {
          error:
            "This pledge has payment activity on record and can't be deleted. Cancel or refund it instead — that keeps the money records intact.",
        },
        { status: 400 }
      );
    }

    creatorPledgesLogger.info(`[DELETE] Starting deletion of pledge ${pledgeId}, current status: ${typedPledge.status}`);

    // Delete in a transaction to handle related records that don't have cascade delete
    await db.$transaction(async (tx) => {
      creatorPledgesLogger.info(`[DELETE] Step 1: Deleting DivinityCoinTransactions`);
      await tx.divinityCoinTransaction.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 2: Deleting EmailLogs`);
      await tx.emailLog.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 3: Deleting SurveyResponses`);
      await tx.surveyResponse.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 4: Deleting DigitalDistributions`);
      await tx.digitalDistribution.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 5: Deleting BackerNotes`);
      await tx.backerNote.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 6: Unlinking EmailCampaignClicks`);
      await tx.emailCampaignClick.updateMany({
        where: { pledgeId },
        data: { pledgeId: null },
      });

      creatorPledgesLogger.info(`[DELETE] Step 7: Deleting FulfillmentActivities`);
      await tx.fulfillmentActivity.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 8: Deleting PledgeAddons`);
      await tx.pledgeAddon.deleteMany({
        where: { pledgeId },
      });

      creatorPledgesLogger.info(`[DELETE] Step 9: Deleting the Pledge itself`);
      // deleteMany scoped to the same status we read above so two
      // concurrent creator deletes don't both run all the related-row
      // deleteMany's above and then one hits P2025 on the final delete.
      // The related-row deleteMany's are all naturally idempotent, so
      // the only thing the CAS protects against is the final .delete
      // throwing P2025 and aborting the transaction.
      await tx.pledge.deleteMany({
        where: { id: pledgeId, status: typedPledge.status },
      });

      creatorPledgesLogger.info(`[DELETE] Step 10: Transaction complete`);
    });

    creatorPledgesLogger.info(`[DELETE] Successfully deleted pledge ${pledgeId}`);

    return NextResponse.json({
      success: true,
      message: "Pledge deleted successfully",
    });
  } catch (error) {
    creatorPledgesLogger.error({ err: formatError(error) }, "Creator delete pledge error:");
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json(
      { error: "Failed to delete pledge", details: errorMessage },
      { status: 500 }
    );
  }
}
