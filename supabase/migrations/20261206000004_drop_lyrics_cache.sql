-- Lyrics were dropped from the plan (2026-12-06). Remove the unused, empty
-- cache table created by 20261206000003. Song suggestions stay.
drop table if exists public.lyrics_cache;
