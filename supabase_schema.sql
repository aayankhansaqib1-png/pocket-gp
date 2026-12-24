-- Pocket GP — All-Time Leaderboard Schema
-- Run this SQL in your Supabase SQL Editor to create the leaderboard table and RLS policies.

create table if not exists public.leaderboard (
  id uuid primary key default gen_random_uuid(),
  player_name text not null check (char_length(trim(player_name)) between 1 and 24),
  kart_color text not null default '#0e5fd8',
  room_code text not null default 'SOLO',
  points integer not null default 0 check (points >= 0),
  finish_position integer not null default 1 check (finish_position >= 1),
  total_time_ms integer not null check (total_time_ms > 0),
  best_lap_ms integer not null check (best_lap_ms > 0),
  got_fastest_lap boolean not null default false,
  tuning jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Indexes for fast Top Points and Fastest Lap leaderboard queries
create index if not exists idx_leaderboard_points
  on public.leaderboard (points desc, total_time_ms asc);

create index if not exists idx_leaderboard_best_lap
  on public.leaderboard (best_lap_ms asc);

-- Enable Row Level Security
alter table public.leaderboard enable row level security;

-- Public read access (no login required — Skribbl.io drop-in style)
drop policy if exists "Public can read leaderboard" on public.leaderboard;
create policy "Public can read leaderboard"
  on public.leaderboard
  for select
  to anon, authenticated
  using (true);

-- Public insert access so players can submit race results without signing in
drop policy if exists "Public can insert race results" on public.leaderboard;
create policy "Public can insert race results"
  on public.leaderboard
  for insert
  to anon, authenticated
  with check (
    char_length(trim(player_name)) between 1 and 24
    and best_lap_ms >= 15000
    and total_time_ms >= 45000
    and points between 0 and 30
  );
