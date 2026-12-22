import { sendEmail } from "./email-config";
import { safeEmailImageUrl } from "./safe-image-url";
import { db } from "@/lib/db";
import { parseIndiekitSettings } from "@/lib/indiekit-settings";

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME || "IndieCrowdfund";
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

/**
 * Send pledge confirmation email to backer
 */
export async function sendPledgeConfirmationEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  projectSlug: string,
  amount: number,
  rewardTitle: string | null,
  chargedImmediately: boolean,
  imageUrl?: string | null,
  currency: string = "USD",
  addons: Array<{ title: string; quantity: number; amount: number }> = [],
  shippingInfo?: {
    name: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
    postalCode: string | null;
    country: string | null;
  } | null,
  projectUrlPath?: string,
  rewardAmount?: number,
  shippingAmount?: number,
  paymentMethod?: "STRIPE" | "DIVINITYCOIN" | "PAYPAL",
  backerNumber?: number | null,
  confirmationNumber?: string,
  // true bypasses the creator's "Send Payment Receipts" toggle — used by
  // the admin manual-resend path, where a human explicitly asked.
  force?: boolean
) {
  // Creator toggle: IndieKit Settings > Payments > "Send Payment
  // Receipts". Looked up by slug (unique) because this legacy positional
  // signature predates projectId being passed around.
  if (!force) {
    try {
      const projectRow = await db.project.findUnique({
        where: { slug: projectSlug },
        select: { indiekitSettings: true },
      });
      const settings = parseIndiekitSettings(projectRow?.indiekitSettings ?? null);
      if (!settings.payments.sendReceipts) {
        return {
          success: true,
          skipped: "sendReceipts disabled for this campaign",
          subject: "",
          html: "",
          error: undefined as string | undefined,
        };
      }
    } catch {
      // A settings hiccup must not block the receipt.
    }
  }

  // Use provided projectUrlPath if available (for vanity URLs), otherwise fallback to legacy format
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/projects/${projectSlug}`;
  const dashboardUrl = `${APP_URL}/dashboard`;

  // Sanitize the image URL before embedding in the email (shared helper).
  // Rejects base64 data URIs and concatenated junk — these would previously
  // embed multi-megabyte blobs directly into the <img src> attribute and
  // bloat AdminEmail/EmailLog/EmailQueue by ~12 MB per sent email.
  const absoluteImageUrl = safeEmailImageUrl(imageUrl, APP_URL);

  // Format amount with the project's currency
  const formatCurrency = (value: number) => new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency,
  }).format(value);

  const formattedAmount = formatCurrency(amount);

  // KIA (Keep It All) and AoN (All or Nothing) need fundamentally
  // different framing here — confusing the two leads to support
  // tickets like "did my card get charged?" because backers can't
  // tell from the email which model they're under. Each campaign type
  // gets its own headline, body copy, status, notice block, and
  // "what happens next" section.
  const headline = chargedImmediately
    ? "Payment Received — Thanks for Backing!"
    : "Pledge Reserved — Card on File";

  const chargeMessage = chargedImmediately
    ? `Your payment of <strong>${formattedAmount}</strong> has been processed successfully. You're officially backing this project!`
    : `<strong>No charge has been made yet.</strong> We've saved your card and will charge <strong>${formattedAmount}</strong> only if this campaign reaches its funding goal. If it falls short, you won't be charged at all.`;

  // Build addons HTML
  const addonsHtml = addons.length > 0 ? addons.map(addon => `
    <tr>
      <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5;">Add-on: ${escapeHtml(addon.title || "")}${addon.quantity > 1 ? ` × ${addon.quantity}` : ""}</td>
      <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; text-align: right;">${formatCurrency(addon.amount)}</td>
    </tr>
  `).join("") : "";

  // Payment method label
  const paymentMethodLabel = paymentMethod === "DIVINITYCOIN" ? "Divinity Payments" : paymentMethod === "PAYPAL" ? "PayPal" : "Card";

  // Build shipping HTML
  const hasShipping = shippingInfo && (shippingInfo.address || shippingInfo.city || shippingInfo.country);
  const shippingHtml = hasShipping ? `
    <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
      <h3 style="margin-top: 0;">Shipping Address</h3>
      <p style="margin: 0; color: #333;">
        ${escapeHtml(shippingInfo?.name || backerName || "")}<br>
        ${escapeHtml(shippingInfo?.address || "")}<br>
        ${escapeHtml([shippingInfo?.city, shippingInfo?.state, shippingInfo?.postalCode].filter(Boolean).join(", "))}<br>
        ${escapeHtml(shippingInfo?.country || "")}
      </p>
    </div>
  ` : "";

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Pledge Confirmation</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">${APP_NAME}</h1>
        </div>

        <div style="background: linear-gradient(135deg, #028858 0%, #10b981 100%); border-radius: 8px; padding: 30px; margin-bottom: 20px; color: white;">
          <h2 style="margin-top: 0; color: white; text-align: center;">${headline}</h2>

          ${absoluteImageUrl ? `<img src="${absoluteImageUrl}" alt="${escapeHtml(projectTitle)}" style="width: 100%; max-width: 500px; height: auto; border-radius: 8px; margin: 20px auto; display: block;">` : ""}

          <div style="background: rgba(255,255,255,0.15); border-radius: 6px; padding: 20px; margin: 20px 0;">
            <h3 style="margin: 0 0 10px 0; color: white;">${escapeHtml(projectTitle)}</h3>
            ${rewardTitle ? `<p style="margin: 0; color: rgba(255,255,255,0.9);">Reward: ${escapeHtml(rewardTitle)}</p>` : `<p style="margin: 0; color: rgba(255,255,255,0.9);">Pledge without reward</p>`}
            ${addons.length > 0 ? `<p style="margin: 5px 0 0 0; color: rgba(255,255,255,0.9);">+ ${addons.length} add-on${addons.length > 1 ? "s" : ""}</p>` : ""}
          </div>

          <p style="text-align: center; margin-bottom: 0;">Hi ${escapeHtml(backerName || "there")},</p>
          <p style="text-align: center;">${chargeMessage}</p>
        </div>

        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <h3 style="margin-top: 0;">Pledge Breakdown</h3>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5;">${escapeHtml(rewardTitle || "Pledge (no reward)")}</td>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; text-align: right;">${rewardAmount !== undefined ? formatCurrency(rewardAmount) : "—"}</td>
            </tr>
            ${addonsHtml}
            ${shippingAmount && shippingAmount > 0 ? `
            <tr>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5;">Shipping${shippingInfo?.country ? ` (${escapeHtml(shippingInfo.country)})` : ""}</td>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; text-align: right;">${formatCurrency(shippingAmount)}</td>
            </tr>
            ` : ""}
            <tr style="background: #f0f0f0;">
              <td style="padding: 12px 8px; font-weight: 600; font-size: 16px;">Total</td>
              <td style="padding: 12px 8px; text-align: right; font-weight: 600; font-size: 16px; color: #028858;">${formattedAmount}</td>
            </tr>
          </table>
          <div style="margin-top: 15px; padding-top: 15px; border-top: 1px solid #e5e5e5;">
            <table style="width: 100%; border-collapse: collapse;">
              ${backerNumber ? `
              <tr>
                <td style="padding: 4px 0; color: #666;">Backer Number</td>
                <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #028858;">#${backerNumber}</td>
              </tr>
              ` : ""}
              ${confirmationNumber ? `
              <tr>
                <td style="padding: 4px 0; color: #666;">Confirmation #</td>
                <td style="padding: 4px 0; text-align: right; font-weight: 500; font-family: monospace; font-size: 12px;">${confirmationNumber}</td>
              </tr>
              ` : ""}
              <tr>
                <td style="padding: 4px 0; color: #666;">Payment Method</td>
                <td style="padding: 4px 0; text-align: right; font-weight: 500;">${paymentMethodLabel}</td>
              </tr>
              <tr>
                <td style="padding: 4px 0; color: #666;">Status</td>
                <td style="padding: 4px 0; text-align: right; font-weight: 600; color: #028858;">${chargedImmediately ? "✓ Paid" : "Card Saved · No charge yet"}</td>
              </tr>
            </table>
          </div>
        </div>

        ${shippingHtml}

        ${!chargedImmediately ? `
        <div style="background: #fffbeb; border-radius: 8px; padding: 15px; margin-bottom: 20px; border: 1px solid #fef3c7;">
          <p style="margin: 0 0 8px 0; font-size: 14px;"><strong>When will my card be charged?</strong></p>
          <p style="margin: 0; font-size: 14px;">Your card will <strong>only</strong> be charged if <em>${escapeHtml(projectTitle)}</em> reaches its funding goal by the campaign deadline. If the campaign doesn't reach its goal, your card is never charged and the saved card is dropped.</p>
        </div>
        ` : ""}

        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <p style="margin: 0 0 15px 0;"><strong>What happens next?</strong></p>
          ${chargedImmediately
            ? `<p style="margin: 0; color: #666;">Your payment is confirmed and your slot is locked in. You'll receive updates from the creator as the project progresses. ${!hasShipping ? "We'll send a survey to collect shipping details closer to the estimated delivery date." : "The creator will reach out when it's time to ship your rewards."}</p>`
            : `<p style="margin: 0; color: #666;">Watch for an email if the campaign hits its goal — that's when we'll charge your card. You'll get a separate payment-confirmation email at that point. ${!hasShipping ? "Once funded, we'll send a survey to collect shipping details closer to the estimated delivery date." : "Once funded, the creator will reach out when it's time to ship your rewards."}</p>`}
        </div>

        <div style="text-align: center; margin: 20px 0;">
          <a href="${projectUrl}" style="display: inline-block; background: #028858; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500; margin-right: 10px;">
            View Project
          </a>
          <a href="${dashboardUrl}" style="display: inline-block; background: #333; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500;">
            My Dashboard
          </a>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>Your contribution goes to IndieCrowdfund (a DBA of Divinity Comics Inc.) in support of its Grant Program. You are backing the creation of this project, not purchasing a product; rewards are offered by the creator and are not guaranteed.</p>
          <p>You received this email because you backed a project on ${APP_NAME}.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const safeTitle = projectTitle.replace(/[\r\n]/g, " ");
  const subject = chargedImmediately
    ? `Payment received — your "${safeTitle}" pledge is confirmed`
    : `Pledge reserved for "${safeTitle}" — card saved, not yet charged`;
  const result = await sendEmail({
    to: email,
    subject,
    html,
    skipUnsubscribeCheck: true, // Transactional: always send pledge confirmations
  });

  // Return both the result and the email content for logging
  return {
    ...result,
    subject,
    html,
  };
}

/**
 * Send pledge modification email (price change / addon swap)
 */
export async function sendPledgeModificationEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  oldAmount: number,
  newAmount: number,
  amountDifference: number,
  changeType: "upcharge" | "refund" | "no_change",
  newRewardTitle: string | null,
  newAddons: Array<{ title: string; quantity: number; amount: number }>,
  projectUrlPath?: string,
  currency: string = "USD"
) {
  const dashboardUrl = `${APP_URL}/dashboard/backer`;
  const currencySymbol = currency === "USD" ? "$" : currency;

  const changeLabel = changeType === "upcharge"
    ? `An additional charge of <strong>${currencySymbol}${Math.abs(amountDifference).toFixed(2)}</strong> has been applied to your payment method.`
    : changeType === "refund"
    ? `A refund of <strong>${currencySymbol}${Math.abs(amountDifference).toFixed(2)}</strong> has been issued to your original payment method. This typically takes 5-10 business days to appear.`
    : "Your selections have been updated with no price change.";

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Pledge Updated</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">Pledge Updated</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">Your pledge for &ldquo;${escapeHtml(projectTitle)}&rdquo; has been modified</p>
        </div>

        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "Backer")},</p>

          <p>Your pledge selections have been updated successfully.</p>

          <div style="background: #f8f9fa; border-radius: 8px; padding: 20px; margin: 20px 0;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: #666;">Previous Amount</td>
                <td style="padding: 8px 0; text-align: right; text-decoration: line-through; color: #999;">${currencySymbol}${oldAmount.toFixed(2)}</td>
              </tr>
              <tr style="border-top: 1px solid #e0e0e0;">
                <td style="padding: 8px 0; font-weight: bold;">New Amount</td>
                <td style="padding: 8px 0; text-align: right; font-weight: bold; font-size: 18px; color: #10b981;">${currencySymbol}${newAmount.toFixed(2)}</td>
              </tr>
              ${amountDifference !== 0 ? `
              <tr style="border-top: 1px solid #e0e0e0;">
                <td style="padding: 8px 0; color: ${changeType === "refund" ? "#10b981" : "#f59e0b"};">${changeType === "refund" ? "Refund" : "Additional Charge"}</td>
                <td style="padding: 8px 0; text-align: right; color: ${changeType === "refund" ? "#10b981" : "#f59e0b"}; font-weight: bold;">${changeType === "refund" ? "-" : "+"}${currencySymbol}${Math.abs(amountDifference).toFixed(2)}</td>
              </tr>
              ` : ""}
            </table>
          </div>

          ${newRewardTitle ? `
          <div style="margin: 15px 0;">
            <p style="font-weight: bold; margin-bottom: 5px;">Reward Tier:</p>
            <p style="color: #666; margin: 0;">${escapeHtml(newRewardTitle)}</p>
          </div>
          ` : ""}

          ${newAddons.length > 0 ? `
          <div style="margin: 15px 0;">
            <p style="font-weight: bold; margin-bottom: 5px;">Add-ons:</p>
            ${newAddons.map(a => `<p style="color: #666; margin: 2px 0;">${escapeHtml(a.title)} x${a.quantity} — ${currencySymbol}${(a.amount * a.quantity).toFixed(2)}</p>`).join("")}
          </div>
          ` : ""}

          <div style="background: ${changeType === "refund" ? "#ecfdf5" : changeType === "upcharge" ? "#fffbeb" : "#f0fdf4"}; border-left: 4px solid ${changeType === "refund" ? "#10b981" : changeType === "upcharge" ? "#f59e0b" : "#22c55e"}; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-size: 14px;">${changeLabel}</p>
          </div>

          <div style="text-align: center; margin-top: 25px;">
            <a href="${dashboardUrl}" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">View My Dashboard</a>
          </div>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because you modified your pledge on ${APP_NAME}.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const subject = changeType === "refund"
    ? `Pledge updated — ${currencySymbol}${Math.abs(amountDifference).toFixed(2)} refund for "${projectTitle.replace(/[\r\n]/g, " ")}"`
    : changeType === "upcharge"
    ? `Pledge updated — ${currencySymbol}${Math.abs(amountDifference).toFixed(2)} additional charge for "${projectTitle.replace(/[\r\n]/g, " ")}"`
    : `Your pledge for "${projectTitle.replace(/[\r\n]/g, " ")}" has been updated`;

  const result = await sendEmail({ to: email, subject, html });
  return { ...result, subject, html };
}

/**
 * Send pledge cancellation/refund email
 */
export async function sendPledgeCancellationEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  amount: number,
  wasRefunded: boolean,
  projectUrlPath?: string,
  currency: string = "USD"
) {
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/discover`;
  const currencySymbol = currency === "USD" ? "$" : currency;

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Pledge Cancelled</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, #ef4444 0%, #dc2626 100%); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">Pledge Cancelled</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">&ldquo;${escapeHtml(projectTitle)}&rdquo;</p>
        </div>

        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "Backer")},</p>

          <p>Your pledge of <strong>${currencySymbol}${amount.toFixed(2)}</strong> for &ldquo;${escapeHtml(projectTitle)}&rdquo; has been cancelled.</p>

          ${wasRefunded ? `
          <div style="background: #ecfdf5; border-left: 4px solid #10b981; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #065f46;">Refund Processed</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #047857;">A full refund of <strong>${currencySymbol}${amount.toFixed(2)}</strong> has been issued to your original payment method. This typically takes 5-10 business days to appear on your statement.</p>
          </div>
          ` : `
          <div style="background: #f0fdf4; border-left: 4px solid #22c55e; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-size: 14px; color: #166534;">No payment was collected for this pledge, so no refund is necessary. Your payment authorization has been released.</p>
          </div>
          `}

          <p style="color: #666; font-size: 14px;">If you cancelled by mistake or change your mind, you can always back this project again while the campaign is still active.</p>

          <div style="text-align: center; margin-top: 25px;">
            <a href="${projectUrl}" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">Discover Projects</a>
          </div>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because your pledge on ${APP_NAME} was cancelled.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const subject = wasRefunded
    ? `Pledge cancelled — ${currencySymbol}${amount.toFixed(2)} refund for "${projectTitle.replace(/[\r\n]/g, " ")}"`
    : `Your pledge for "${projectTitle.replace(/[\r\n]/g, " ")}" has been cancelled`;

  const result = await sendEmail({ to: email, subject, html });
  return { ...result, subject, html };
}

/**
 * Send survey completion confirmation email to backer
 */
export async function sendSurveyCompletionEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  rewardTitle: string | null,
  projectSlug: string,
  projectUrlPath?: string,
  /**
   * The backer's actual answers — variant picks (metal / size / cover),
   * custom answers, shipping address. This email is the backer's receipt,
   * and a receipt that says only "complete" caused exactly the support
   * message you would expect: "the confirmation email states nothing
   * regarding metal choice". Optional so older callers keep working.
   */
  selections?: { label: string; value: string }[],
) {
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/projects/${projectSlug}`;
  const dashboardUrl = `${APP_URL}/dashboard/backer`;

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Survey Completed</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">${APP_NAME}</h1>
        </div>

        <div style="background: linear-gradient(135deg, #028858 0%, #10b981 100%); border-radius: 8px; padding: 30px; margin-bottom: 20px; color: white;">
          <div style="text-align: center; margin-bottom: 15px;">
            <div style="display: inline-block; background: rgba(255,255,255,0.2); border-radius: 50%; width: 60px; height: 60px; line-height: 60px; font-size: 28px;">
              &#10003;
            </div>
          </div>
          <h2 style="margin-top: 0; color: white; text-align: center;">Survey Completed!</h2>
          <p style="text-align: center; margin-bottom: 0; color: rgba(255,255,255,0.9);">
            Hi ${escapeHtml(backerName || "there")}, we've received your survey response for <strong>${escapeHtml(projectTitle)}</strong>.
          </p>
        </div>

        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <h3 style="margin-top: 0;">Your Response Has Been Recorded</h3>
          <table style="width: 100%; border-collapse: collapse;">
            <tr>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; color: #666;">Project</td>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; text-align: right; font-weight: 500;">${escapeHtml(projectTitle)}</td>
            </tr>
            ${rewardTitle ? `
            <tr>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; color: #666;">Reward Tier</td>
              <td style="padding: 8px 0; border-bottom: 1px solid #e5e5e5; text-align: right; font-weight: 500;">${escapeHtml(rewardTitle)}</td>
            </tr>
            ` : ""}
            <tr>
              <td style="padding: 8px 0; color: #666;">Status</td>
              <td style="padding: 8px 0; text-align: right; font-weight: 600; color: #028858;">&#10003; Complete</td>
            </tr>
          </table>
        </div>

        ${selections && selections.length > 0 ? `
        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <h3 style="margin-top: 0;">Your Selections</h3>
          <table style="width: 100%; border-collapse: collapse;">
            ${selections.map((sel, i) => `
            <tr>
              <td style="padding: 8px 0; ${i < selections.length - 1 ? "border-bottom: 1px solid #e5e5e5;" : ""} color: #666; vertical-align: top;">${escapeHtml(sel.label)}</td>
              <td style="padding: 8px 0; ${i < selections.length - 1 ? "border-bottom: 1px solid #e5e5e5;" : ""} text-align: right; font-weight: 500;">${escapeHtml(sel.value)}</td>
            </tr>
            `).join("")}
          </table>
          <p style="margin: 10px 0 0 0; color: #999; font-size: 12px;">Spot something wrong? Open your survey from your dashboard (My Pledges &rarr; the pledge &rarr; Survey): you can update your shipping address and buy more add-ons until the creator locks orders. For other changes, message the creator.</p>
        </div>
        ` : ""}

        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <p style="margin: 0 0 10px 0;"><strong>What happens next?</strong></p>
          <p style="margin: 0; color: #666;">The creator now has everything they need to prepare your rewards. You'll receive another email when your order ships. If you need to make any changes, reach out to the project creator.</p>
        </div>

        <div style="text-align: center; margin: 20px 0;">
          <a href="${projectUrl}" style="display: inline-block; background: #028858; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500; margin-right: 10px;">
            View Project
          </a>
          <a href="${dashboardUrl}" style="display: inline-block; background: #333; color: #fff; padding: 12px 30px; text-decoration: none; border-radius: 6px; font-weight: 500;">
            My Dashboard
          </a>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because you completed a survey on ${APP_NAME}.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const subject = `Survey completed for "${projectTitle.replace(/[\r\n]/g, " ")}"`;

  const result = await sendEmail({
    to: email,
    subject,
    html,
    skipUnsubscribeCheck: true,
  });

  return { ...result, subject, html };
}

/**
 * Send balance due email to backer when order has been edited and additional payment is needed
 */
/**
 * What a balance is for, when the creator set it deliberately (a shipping
 * charge, for instance) rather than it falling out of an order edit. Changes
 * the wording and replaces the generic item list with these lines.
 */
export interface BalanceBreakdown {
  reason?: string;
  lines: { label: string; amount: number }[];
}

export async function sendBalanceDueEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  projectSlug: string,
  balanceDue: number,
  paymentToken: string,
  rewardTitle: string | null,
  addons: Array<{ title: string; quantity: number; amount: number }> = [],
  projectUrlPath?: string,
  currency: string = "USD",
  breakdown?: BalanceBreakdown,
) {
  const paymentUrl = `${APP_URL}/pay/balance/${paymentToken}`;
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/projects/${projectSlug}`;

  const formatCurrency = (value: number) => new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: currency,
  }).format(value);

  const formattedBalance = formatCurrency(balanceDue);
  const isShipping = breakdown?.reason === "shipping";
  const headline = isShipping ? "Shipping Due on Your Order" : "Balance Due on Your Order";
  const intro = isShipping
    ? `Hi ${escapeHtml(backerName || "there")}, your rewards from <strong>${escapeHtml(projectTitle)}</strong> are getting ready to ship, and shipping for your order is now being collected.`
    : `Hi ${escapeHtml(backerName || "there")}, your order for <strong>${escapeHtml(projectTitle)}</strong> has been updated and there is an outstanding balance.`;
  const lead = isShipping
    ? "Shipping for your order comes to:"
    : "Your order has been modified and you have an outstanding balance of:";

  const breakdownHtml = breakdown && breakdown.lines.length > 0 ? `
    <div style="margin-top: 15px;">
      <table style="width: 100%; border-collapse: collapse;">
        ${breakdown.lines.map(l => `
        <tr>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; font-size: 14px;">${escapeHtml(l.label)}</td>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; text-align: right; font-size: 14px;">${formatCurrency(l.amount)}</td>
        </tr>
        `).join("")}
      </table>
      ${rewardTitle ? `<p style="margin: 10px 0 0 0; font-size: 13px; color: #666;">Order: ${escapeHtml(rewardTitle)}${addons.length > 0 ? ` + ${addons.map(a => `${escapeHtml(a.title)} x${a.quantity}`).join(", ")}` : ""}</p>` : ""}
    </div>
  ` : "";

  const addonsHtml = breakdownHtml || (addons.length > 0 ? `
    <div style="margin-top: 15px;">
      <p style="margin: 0 0 8px 0; font-weight: 600; font-size: 14px;">Current Order Items:</p>
      <table style="width: 100%; border-collapse: collapse;">
        ${rewardTitle ? `
        <tr>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; font-size: 14px;">${escapeHtml(rewardTitle)}</td>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; text-align: right; font-size: 14px;">Reward</td>
        </tr>
        ` : ""}
        ${addons.map(a => `
        <tr>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; font-size: 14px;">${escapeHtml(a.title)} x${a.quantity}</td>
          <td style="padding: 6px 0; border-bottom: 1px solid #eee; text-align: right; font-size: 14px;">${formatCurrency(a.amount * a.quantity)}</td>
        </tr>
        `).join("")}
      </table>
    </div>
  ` : "");

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>${headline}</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px;">
          <h1 style="color: #333; margin: 0;">${APP_NAME}</h1>
        </div>

        <div style="background: linear-gradient(135deg, #0d9488 0%, #14b8a6 100%); border-radius: 8px; padding: 30px; margin-bottom: 20px; color: white;">
          <div style="text-align: center; margin-bottom: 15px;">
            <div style="display: inline-block; background: rgba(255,255,255,0.2); border-radius: 50%; width: 60px; height: 60px; line-height: 60px; font-size: 28px;">
              &#36;
            </div>
          </div>
          <h2 style="margin-top: 0; color: white; text-align: center;">${headline}</h2>
          <p style="text-align: center; margin-bottom: 0; color: rgba(255,255,255,0.9);">
            ${intro}
          </p>
        </div>

        <div style="background: #f9f9f9; border-radius: 8px; padding: 20px; margin-bottom: 20px;">
          <h3 style="margin-top: 0;">Payment Required</h3>
          <p style="margin: 0 0 10px 0;">
            ${lead}
          </p>
          <div style="text-align: center; padding: 15px; background: white; border-radius: 8px; border: 2px solid #0d9488; margin: 15px 0;">
            <p style="font-size: 32px; font-weight: bold; color: #0d9488; margin: 0;">${formattedBalance}</p>
            <p style="font-size: 14px; color: #666; margin: 5px 0 0 0;">Amount Due</p>
          </div>
          ${addonsHtml}
        </div>

        <div style="text-align: center; margin-bottom: 20px;">
          <a href="${paymentUrl}" style="display: inline-block; background: #0d9488; color: white; padding: 14px 32px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">
            Pay ${formattedBalance} Now
          </a>
          <p style="font-size: 12px; color: #999; margin-top: 10px;">
            This payment link expires in 30 days.
          </p>
        </div>

        <div style="background: #f0f9ff; border-radius: 8px; padding: 15px; margin-bottom: 20px; border-left: 4px solid #0d9488;">
          <p style="margin: 0; font-size: 14px; color: #555;">
            If you have any questions about this charge, please contact the project creator through the
            <a href="${projectUrl}" style="color: #0d9488;">project page</a>.
          </p>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because you backed &ldquo;${escapeHtml(projectTitle)}&rdquo; on ${APP_NAME}.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const subject = isShipping
    ? `Shipping due: ${formattedBalance} for "${projectTitle.replace(/[\r\n]/g, " ")}"`
    : `Balance due: ${formattedBalance} for "${projectTitle.replace(/[\r\n]/g, " ")}"`;

  const result = await sendEmail({ to: email, subject, html, skipUnsubscribeCheck: true });
  return { ...result, subject, html };
}

/**
 * Send refund request decision email (approved or denied)
 */
export async function sendRefundRequestDecisionEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  amount: number,
  decision: "approved" | "denied",
  creatorNote?: string | null,
  currency: string = "USD"
) {
  const currencySymbol = currency === "USD" ? "$" : currency;
  const isApproved = decision === "approved";

  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Refund Request ${isApproved ? "Approved" : "Denied"}</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, ${isApproved ? "#10b981 0%, #059669 100%" : "#ef4444 0%, #dc2626 100%"}); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">Refund Request ${isApproved ? "Approved" : "Denied"}</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">&ldquo;${escapeHtml(projectTitle)}&rdquo;</p>
        </div>

        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "Backer")},</p>

          <p>The creator has reviewed your refund request for your <strong>${currencySymbol}${amount.toFixed(2)}</strong> pledge to &ldquo;${escapeHtml(projectTitle)}&rdquo;.</p>

          ${isApproved ? `
          <div style="background: #ecfdf5; border-left: 4px solid #10b981; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #065f46;">&#10003; Refund Approved &amp; Processed</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #047857;">A full refund of <strong>${currencySymbol}${amount.toFixed(2)}</strong> has been issued to your original payment method. This typically takes 5–10 business days to appear on your statement.</p>
          </div>
          ` : `
          <div style="background: #fef2f2; border-left: 4px solid #ef4444; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #991b1b;">&#10007; Refund Request Denied</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #b91c1c;">The creator has reviewed your request and was unable to approve a refund at this time. Your pledge remains active.</p>
          </div>
          `}

          ${creatorNote ? `
          <div style="background: #f0f9ff; border-left: 4px solid #0ea5e9; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #0c4a6e; font-size: 14px;">Message from the creator:</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #0369a1;">${escapeHtml(creatorNote)}</p>
          </div>
          ` : ""}

          <p style="color: #666; font-size: 14px;">If you have questions, you can reply directly to this email or contact the project creator through your backer dashboard.</p>

          <div style="text-align: center; margin-top: 25px;">
            <a href="${APP_URL}/dashboard/backer" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">View My Pledges</a>
          </div>
        </div>

        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because you submitted a refund request on ${APP_NAME}.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;

  const subject = isApproved
    ? `Refund approved — ${currencySymbol}${amount.toFixed(2)} for "${projectTitle.replace(/[\r\n]/g, " ")}"`
    : `Refund request update for "${projectTitle.replace(/[\r\n]/g, " ")}"`;

  const result = await sendEmail({ to: email, subject, html });
  return { ...result, subject, html };
}

/**
 * A backer was charged twice for one pledge (two DivinityCoin checkout
 * sessions both captured) and the duplicate has just been refunded. Their
 * pledge is unaffected; this is purely a "we saw it, money is on its way
 * back" note so they don't dispute the second charge.
 */
export async function sendDuplicateChargeRefundedEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  pledgeAmount: number,
  refundedAmount: number,
  projectUrlPath?: string,
  currency: string = "USD"
) {
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/dashboard/pledges`;
  const sym = currency === "USD" ? "$" : currency;
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Duplicate charge refunded</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, #0d9488 0%, #0f766e 100%); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">We refunded a duplicate charge</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">&ldquo;${escapeHtml(projectTitle)}&rdquo;</p>
        </div>
        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "there")},</p>
          <p>While reviewing payments for &ldquo;${escapeHtml(projectTitle)}&rdquo; we found that your card was charged <strong>twice</strong> for a single pledge of <strong>${sym}${pledgeAmount.toFixed(2)}</strong>. That was our checkout&rsquo;s fault, not yours, and we are sorry.</p>
          <div style="background: #ecfdf5; border-left: 4px solid #10b981; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #065f46;">Refund issued: ${sym}${refundedAmount.toFixed(2)}</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #047857;">The duplicate charge has been refunded to the card it was taken from. Refunds usually show on a statement within 5&ndash;10 business days. You do not need to do anything.</p>
          </div>
          <p>Your pledge itself is unchanged: it is still confirmed, still counts toward the campaign, and your rewards are not affected.</p>
          <p style="color: #666; font-size: 14px;">If the refund has not appeared after ten business days, reply to this email and we will chase it with the processor for you.</p>
          <div style="text-align: center; margin-top: 25px;">
            <a href="${projectUrl}" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">View the campaign</a>
          </div>
        </div>
        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because of a payment on your ${APP_NAME} account.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;
  const subject = `We refunded a duplicate ${sym}${refundedAmount.toFixed(2)} charge for "${projectTitle.replace(/[\r\n]/g, " ")}"`;
  const text = `Hi ${backerName || "there"},\n\nYour card was charged twice for a single ${sym}${pledgeAmount.toFixed(2)} pledge to "${projectTitle}". That was our checkout's fault and we are sorry.\n\nThe duplicate ${sym}${refundedAmount.toFixed(2)} has been refunded to the same card; refunds usually appear within 5-10 business days. Your pledge itself is unchanged.\n\nIf it has not appeared after ten business days, reply to this email.\n\n${projectUrl}`;
  const result = await sendEmail({ to: email, subject, html, text, skipUnsubscribeCheck: true });
  return { ...result, subject, html };
}

/**
 * We told a backer their pledge was confirmed, then found the payment never
 * actually completed at the processor (the gateway reported a session as
 * complete that Stripe never captured). The pledge has been reversed; no
 * money was taken. Honest about the mistake, and gives them the way back in
 * if the campaign is still open.
 */
export async function sendPledgeConfirmationRevokedEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  amount: number,
  campaignStillOpen: boolean,
  projectUrlPath?: string,
  currency: string = "USD"
) {
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/discover`;
  const sym = currency === "USD" ? "$" : currency;
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>About your pledge</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, #d97706 0%, #b45309 100%); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">Your payment did not go through</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">&ldquo;${escapeHtml(projectTitle)}&rdquo;</p>
        </div>
        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "there")},</p>
          <p>We owe you a correction. We sent you a confirmation for a <strong>${sym}${amount.toFixed(2)}</strong> pledge to &ldquo;${escapeHtml(projectTitle)}&rdquo;, but on checking with the card processor we found the payment was never completed. <strong>No money was taken from your card.</strong></p>
          <div style="background: #fffbeb; border-left: 4px solid #f59e0b; padding: 15px; border-radius: 0 8px 8px 0; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; color: #92400e;">What this means</p>
            <p style="margin: 5px 0 0; font-size: 14px; color: #a16207;">The pledge has been removed from your account and from the campaign total. Nothing is owed and there is nothing to refund. The confirmation you received earlier was sent in error, and we are sorry for the confusion.</p>
          </div>
          ${campaignStillOpen ? `
          <p>The campaign is still open. If you would like to back it, you can place the pledge again and the payment will be taken normally:</p>
          <div style="text-align: center; margin-top: 25px;">
            <a href="${projectUrl}" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">Back this project</a>
          </div>
          ` : `
          <p>The campaign has since closed, so the pledge cannot be placed again here. If you would still like a copy, reply to this email and we will put you in touch with the creator.</p>
          `}
          <p style="color: #666; font-size: 14px; margin-top: 25px;">If your card statement shows a charge for this pledge, reply to this email with the date and amount and we will sort it out immediately.</p>
        </div>
        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because of a pledge on your ${APP_NAME} account.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;
  const subject = `Correction: your ${sym}${amount.toFixed(2)} pledge for "${projectTitle.replace(/[\r\n]/g, " ")}" was not paid`;
  const text = `Hi ${backerName || "there"},\n\nWe owe you a correction. We sent a confirmation for a ${sym}${amount.toFixed(2)} pledge to "${projectTitle}", but the card processor shows the payment was never completed. No money was taken from your card.\n\nThe pledge has been removed from your account and from the campaign total. Nothing is owed and there is nothing to refund. Sorry for the confusion.\n\n${campaignStillOpen ? `The campaign is still open; you can place the pledge again here: ${projectUrl}` : "The campaign has since closed. Reply to this email if you would still like a copy and we will put you in touch with the creator."}\n\nIf your statement does show a charge for this pledge, reply with the date and amount and we will sort it out immediately.`;
  const result = await sendEmail({ to: email, subject, html, text, skipUnsubscribeCheck: true });
  return { ...result, subject, html };
}

/**
 * Receipt for a balance or shipping payment made through the pay link.
 * The pay page promises "a confirmation will be sent to your email"; this
 * is it. Sent from confirmBalancePayment whichever path confirmed it.
 */
export async function sendBalancePaidEmail(
  email: string,
  backerName: string,
  projectTitle: string,
  amount: number,
  reason: string | null,
  projectUrlPath?: string,
  currency: string = "USD"
) {
  const projectUrl = projectUrlPath ? `${APP_URL}${projectUrlPath}` : `${APP_URL}/dashboard/pledges`;
  const sym = currency === "USD" ? "$" : currency;
  const what = reason === "shipping" ? "shipping" : "balance";
  const html = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Payment received</title>
      </head>
      <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f5f5f5;">
        <div style="background: linear-gradient(135deg, #0d9488 0%, #0f766e 100%); padding: 30px; border-radius: 12px 12px 0 0; text-align: center;">
          <h1 style="color: white; margin: 0; font-size: 24px;">Payment received</h1>
          <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0; font-size: 14px;">&ldquo;${escapeHtml(projectTitle)}&rdquo;</p>
        </div>
        <div style="background: white; padding: 30px; border-radius: 0 0 12px 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
          <p style="font-size: 16px;">Hi ${escapeHtml(backerName || "there")},</p>
          <p>Thank you. Your ${what} payment of <strong>${sym}${amount.toFixed(2)}</strong> for &ldquo;${escapeHtml(projectTitle)}&rdquo; has been received and recorded on your order.</p>
          ${reason === "shipping" ? `<p>Your rewards will ship to the address on your survey. You will get another email with tracking when they go out.</p>` : `<p>Your order is up to date; nothing further is owed.</p>`}
          <div style="text-align: center; margin-top: 25px;">
            <a href="${projectUrl}" style="display: inline-block; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; text-decoration: none; padding: 12px 30px; border-radius: 8px; font-weight: bold;">View the campaign</a>
          </div>
        </div>
        <div style="text-align: center; color: #999; font-size: 12px; margin-top: 30px;">
          <p>You received this email because of a payment on your ${APP_NAME} account.</p>
          <p>&copy; ${new Date().getFullYear()} ${APP_NAME}. All rights reserved.</p>
        </div>
      </body>
    </html>
  `;
  const subject = `Payment received: ${sym}${amount.toFixed(2)} ${what} for "${projectTitle.replace(/[\r\n]/g, " ")}"`;
  const text = `Hi ${backerName || "there"},\n\nYour ${what} payment of ${sym}${amount.toFixed(2)} for "${projectTitle}" has been received and recorded on your order.\n\n${reason === "shipping" ? "Your rewards will ship to the address on your survey; you will get tracking by email when they go out." : "Your order is up to date; nothing further is owed."}\n\n${projectUrl}`;
  const result = await sendEmail({ to: email, subject, html, text, skipUnsubscribeCheck: true });
  return { ...result, subject, html };
}
