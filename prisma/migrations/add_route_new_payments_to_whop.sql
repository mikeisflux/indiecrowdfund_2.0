-- Migration: payment routing switch.
-- Applied automatically by build-and-swap.sh.
--
-- Adds the switch that sends every new payment on a Divinity Payments
-- campaign through Whop. It is created OFF: deploying changes nothing until
-- an admin turns it on in Admin → Settings → Payments, which first checks
-- that the Whop connection works.

ALTER TABLE "PlatformSettings"
  ADD COLUMN IF NOT EXISTS "routeNewPaymentsToWhop" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "PlatformSettings"
  ADD COLUMN IF NOT EXISTS "routeNewPaymentsToWhopAt" TIMESTAMP(3);
