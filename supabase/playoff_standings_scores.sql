-- Apply in a test database before deploying the standings routes.
-- Legacy fantasy_points are not backfilled: zero was also the ungraded default.
begin;
create table if not exists public.playoff_official_scores (
  pick_id uuid primary key references public.playoff_fantasy_picks(id) on delete cascade,
  athlete_id uuid not null,
  points numeric not null,
  graded_at timestamptz not null default now()
);
alter table public.playoff_official_scores enable row level security;
revoke all on public.playoff_official_scores from public, anon, authenticated;
grant select, insert, update on public.playoff_official_scores to service_role;
commit;
