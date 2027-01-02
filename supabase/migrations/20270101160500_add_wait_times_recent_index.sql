-- Add back a season-agnostic index for "most recent recorded_at" queries.
--
-- Root cause: 20261230060000_fix_prune_waits_timeout.sql correctly dropped
-- the old plain idx_waits_recorded_at btree (it was causing prune-waits'
-- regular-season pass to scan ~854K special-season rows it didn't need) and
-- replaced it with two season-partial indexes. But that left no index at
-- all for a query that orders/filters by recorded_at WITHOUT a season
-- predicate — e.g. "what's the latest row overall / per park." Confirmed
-- 2027-01-01: a health check doing exactly that timed out with Postgres
-- error 57014 (statement timeout) on wait_times (~1M+ rows), even filtered
-- to a single park, because neither partial index matches a query with no
-- season clause.
--
-- Fix: a narrow covering index for this one access pattern. INCLUDE (park)
-- lets "latest N rows" / "latest row per park" be answered straight from
-- the index with no extra heap lookup, same trick as idx_wait_times_predictor.
--
-- This is additive, not a revert: prune-waits' two queries both filter on
-- season explicitly, so they still match idx_wait_times_prune_regular /
-- idx_wait_times_prune_special exactly (more specific than this one) and
-- keep using those — this does not reopen the Dec 30 timeout.
--
-- Run this on its own in the Supabase SQL Editor (or `supabase db query
-- --linked`) — CREATE INDEX CONCURRENTLY cannot run inside a transaction
-- block, matching the precedent in the two prior index migrations.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wait_times_recent
  ON public.wait_times (recorded_at DESC)
  INCLUDE (park);
