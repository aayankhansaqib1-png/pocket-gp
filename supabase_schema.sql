-- Pocket GP — Global All-Time Online Leaderboard Schema
-- Run this SQL in your Supabase SQL Editor to create the global online leaderboard table and RLS policies.

create table if not exists public.online_race_results (
  id uuid primary key default gen_random_uuid(),
  driver_name text not null check (char_length(trim(driver_name)) between 1 and 24),
  livery_color text not null default '#0e5fd8',
  room_code text not null check (char_length(trim(room_code)) between 1 and 12),
  track_name text not null default 'Grand Prix Circuit',
  finish_position integer not null check (finish_position >= 1),
  total_players integer not null default 1 check (total_players >= 1),
  total_race_time_ms integer not null check (total_race_time_ms > 0),
  best_lap_ms integer not null check (best_lap_ms > 0),
  top_speed_kmh integer not null default 0 check (top_speed_kmh >= 0),
  created_at timestamptz not null default now()
);

-- Indexes for fast Top Times, Online Winners, and Fastest Laps queries
create index if not exists idx_online_race_results_total_time
  on public.online_race_results (total_race_time_ms asc);

create index if not exists idx_online_race_results_best_lap
  on public.online_race_results (best_lap_ms asc);

create index if not exists idx_online_race_results_winners
  on public.online_race_results (created_at desc)
  where finish_position = 1;

create index if not exists idx_online_race_results_driver
  on public.online_race_results (lower(driver_name), total_race_time_ms asc);

-- Enable Row Level Security
alter table public.online_race_results enable row level security;

-- Public read access (no login required — drop-in multiplayer leaderboard)
drop policy if exists "Public can read online race results" on public.online_race_results;
create policy "Public can read online race results"
  on public.online_race_results
  for select
  to anon, authenticated
  using (true);

-- Public insert access for completed online multiplayer races only (never SOLO)
drop policy if exists "Public can insert online race results" on public.online_race_results;
create policy "Public can insert online race results"
  on public.online_race_results
  for insert
  to anon, authenticated
  with check (
    char_length(trim(driver_name)) between 1 and 24
    and upper(trim(room_code)) <> 'SOLO'
    and finish_position >= 1
    and total_players >= 1
    and finish_position <= total_players
    and total_race_time_ms >= 15000
    and best_lap_ms >= 5000
    and top_speed_kmh between 0 and 350
  );
