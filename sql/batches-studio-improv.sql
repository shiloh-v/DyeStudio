-- Pipeline "Studio Improv" flag
-- ------------------------------------------------------------------
-- Adds a "studioImprov" column to public.batches. The app sets it when a
-- batch's skeins (or some of them, split into their own batch) are marked
-- Studio Improv at the labeling stage. Those skeins then count as the
-- "Studio Improv" color in Demand / On hand / packing slips, matching the
-- Studio Improv listings in Shopify, instead of the recipe they were dyed as.
--
-- WITHOUT THIS MIGRATION storage.ts strips the unknown column on save, so
-- the flag is lost and the batch goes back to counting as its recipe.
--
-- Run in the Supabase SQL editor (project hqjuyceebdujenrrtoth).
-- BACKUP FIRST (dev-notes rule):
--   node --env-file=.env scripts/backup.mjs

ALTER TABLE public.batches
  ADD COLUMN IF NOT EXISTS "studioImprov" boolean;

-- PostgREST caches the schema; reload it so the new column is writable now.
NOTIFY pgrst, 'reload schema';
