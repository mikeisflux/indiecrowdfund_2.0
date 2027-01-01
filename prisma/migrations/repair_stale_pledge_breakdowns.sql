-- Migration: repair order breakdowns left stale by pledge modifications.
-- Applied automatically by build-and-swap.sh.
--
-- When a backer changed their reward or removed add-ons and was refunded the
-- difference, the pledge's `amount` was lowered but rewardAmount /
-- addonsAmount kept their old values. The balance-due calculation adds those
-- columns up, so these orders showed a balance equal to the money already
-- refunded (a $20 add-on removed in October became a "$20 balance due" email
-- in December). The code path is fixed in the same commit; this corrects the
-- rows it already left behind.
--
-- Deliberately narrow. A row is touched only when ALL of these hold:
--   * the order is paid (COMPLETED) and not deleted;
--   * the creator has not set a balance on it (metadata.balanceDue absent),
--     so nothing a creator asked for is cleared;
--   * the stored columns claim more than was paid;
--   * what was paid equals, to the cent, the order's real line items:
--     the reward's price + the PledgeAddon rows + the stored shipping.
-- An order that genuinely owes money (shipping added later, for example)
-- fails the last test and is left alone. Re-running changes nothing.
--
-- metadata.balanceDueAmount is the figure snapshotted when a balance email
-- was sent; it is removed so no screen repeats the wrong number. The pay
-- link token is kept, so a backer who opens the old email sees "Nothing is
-- owed" rather than a dead link.

WITH fixable AS (
  SELECT p.id,
         r.amount AS reward_price,
         COALESCE((SELECT SUM(pa.amount) FROM "PledgeAddon" pa WHERE pa."pledgeId" = p.id), 0) AS addon_rows
  FROM "Pledge" p
  JOIN "Reward" r ON r.id = p."rewardId"
  WHERE p."deletedAt" IS NULL
    AND p.status = 'COMPLETED'
    AND (p.metadata->>'balanceDue') IS NULL
    AND p."rewardAmount" + p."addonsAmount" + p."shippingAmount" > p.amount + 0.005
)
UPDATE "Pledge" p
SET "rewardAmount" = f.reward_price,
    "addonsAmount" = f.addon_rows,
    metadata = CASE WHEN p.metadata IS NULL THEN NULL ELSE p.metadata::jsonb - 'balanceDueAmount' END
FROM fixable f
WHERE p.id = f.id
  AND ABS(p.amount - (f.reward_price + f.addon_rows + p."shippingAmount")) < 0.005;
