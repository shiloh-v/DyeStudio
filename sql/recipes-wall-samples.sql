-- Recipes: which bases a colorway has a mini on the studio sample wall
-- (e.g. ["Nova Fingering", "Luna DK"]). See src/lib/wallSamples.ts.
-- ------------------------------------------------------------------
-- Run in the Supabase SQL editor (project hqjuyceebdujenrrtoth).
-- BACKUP FIRST (dev-notes rule):
--   node --env-file=.env scripts/backup.mjs

ALTER TABLE public.recipes
  ADD COLUMN IF NOT EXISTS "wallSamples" jsonb;

-- PostgREST caches the schema; reload it so the new column is writable now.
NOTIFY pgrst, 'reload schema';
