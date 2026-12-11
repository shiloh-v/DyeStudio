-- Pipeline outcomes: Studio Improv / Studio Seconds / Loss
-- ------------------------------------------------------------------
-- Adds outcome columns to public.batches. The Pipeline's
-- "Improv · Seconds · Loss" button sets them on a batch (or on some of its
-- skeins, split into their own batch):
--   outcome      'improv'  → sold as the "Studio Improv" color
--                'seconds' → sold as the "Studio Seconds" color (discounted)
--                'loss'    → written off (too tangled…): off the board and out
--                            of stock; its cost shows in the Losses list
--   outcomeAt    when it was set
--   outcomeNote  what happened (optional)
-- Improv/Seconds batches count as those colors in Demand / On hand / packing
-- slips, matching the Shopify listings, instead of the recipe they were dyed as.
--
-- WITHOUT THIS MIGRATION storage.ts strips the unknown columns on save, so
-- the mark is lost and the batch goes back to counting as its recipe.
--
-- Run in the Supabase SQL editor (project hqjuyceebdujenrrtoth).
-- BACKUP FIRST (dev-notes rule):
--   node --env-file=.env scripts/backup.mjs

ALTER TABLE public.batches
  ADD COLUMN IF NOT EXISTS "outcome"     text,
  ADD COLUMN IF NOT EXISTS "outcomeAt"   timestamptz,
  ADD COLUMN IF NOT EXISTS "outcomeNote" text;

-- PostgREST caches the schema; reload it so the new columns are writable now.
NOTIFY pgrst, 'reload schema';
