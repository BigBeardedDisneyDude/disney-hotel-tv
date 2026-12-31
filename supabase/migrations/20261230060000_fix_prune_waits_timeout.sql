-- Fix: prune-waits regular-pass SELECT hitting the statement timeout
-- (code 57014), reported 2026-12-30.
--
-- Root cause: idx_waits_recorded_at was a plain btree on (recorded_at) with
-- no season awareness. The prune-waits "regular" pass scans it ascending
-- from the oldest row looking for season='regular' rows past the 120-day
-- cutoff. Since special-season data is intentionally kept up to 365 days
-- (see predict-core.js season-bucketed rollup), ~854K old "summer" rows
-- sit chronologically in front of the much smaller handful of stale
-- "regular" rows, and had to be scanned and filtered out (Rows Removed by
-- Filter) every single weekly run. That's cheap when the page cache is
-- warm, but blows past the free-tier statement_timeout under any real
-- load or cold cache. Confirmed via EXPLAIN (ANALYZE, BUFFERS): the old
-- plan needed shared hit=12701 buffers to return one 5000-row page;
-- Rows Removed by Filter: 854185.
--
-- This problem is not a one-off: it persists until the summer-2026 data
-- ages out past the 365-day special-season cutoff (~June 2027), so it
-- needed a real index fix rather than waiting it out.
--
-- Fix: replace the one plain index with two partial indexes, each one
-- matching a prune-waits pass's WHERE clause exactly, so season filtering
-- is satisfied by the index itself (no Filter/Rows-Removed step at all).
-- Confirmed after: same query needs only shared hit=82 buffers.
--
-- idx_waits_recorded_at wasn't used anywhere else (grepped the codebase —
-- the only other recorded_at references are set-on-insert, not query
-- filters), so it was dropped outright rather than kept alongside these.
--
-- Run this on its own in the Supabase SQL Editor (or `supabase db query
-- --linked`), one statement at a time — CREATE/DROP INDEX CONCURRENTLY
-- cannot run inside a transaction block, matching the precedent in
-- 20260907054704_add_wait_times_indexes.sql.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wait_times_prune_regular
  ON public.wait_times (recorded_at)
  WHERE season = 'regular';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_wait_times_prune_special
  ON public.wait_times (recorded_at)
  WHERE season <> 'regular';

DROP INDEX CONCURRENTLY IF EXISTS idx_waits_recorded_at;
