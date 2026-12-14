-- Migration: activity type for a creator setting an order's fulfilment
-- status by hand (Complete back to In Progress, and the rest).
-- Applied automatically by build-and-swap.sh.
ALTER TYPE "ActivityType" ADD VALUE IF NOT EXISTS 'ORDER_STATUS_CHANGED';
