-- Inventory "On order" (incoming stock)
-- ------------------------------------------------------------------
-- Adds two columns to public.inventory:
--   "onOrder"      how much is ordered but not here yet, in the item's
--                  unit (dye powder: grams; yarn: skeins).
--   "onOrderDate"  optional expected arrival date (YYYY-MM-DD).
--
-- Yarn to order, Dye to order, the Today order cards and the low-stock
-- alerts subtract what's on order so they stop asking for things you
-- already bought. "Received" (Inventory) or Receive shipment moves it
-- into the quantity on hand.
--
-- WITHOUT THIS MIGRATION the app still works, but storage.ts strips the
-- unknown columns on save, so "Mark ordered" doesn't stick.
--
-- Safe to run more than once. Nothing to backfill: every item starts
-- with nothing on order.

ALTER TABLE public.inventory
  ADD COLUMN IF NOT EXISTS "onOrder" numeric,
  ADD COLUMN IF NOT EXISTS "onOrderDate" date;

-- Verify: both columns exist.
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'inventory'
  AND column_name IN ('onOrder', 'onOrderDate');
