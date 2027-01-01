-- Saved-card tokens for All-or-Nothing pledges taken through Whop.
-- Tokens only (payment method id, member id, setup intent id); no card data.
ALTER TABLE "Pledge" ADD COLUMN IF NOT EXISTS "whopPaymentMethodId" TEXT;
ALTER TABLE "Pledge" ADD COLUMN IF NOT EXISTS "whopMemberId" TEXT;
ALTER TABLE "Pledge" ADD COLUMN IF NOT EXISTS "whopSetupIntentId" TEXT;
