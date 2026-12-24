import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { LeaderboardRow, TuningConfig } from '../types';

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL ?? '').trim();
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim();

const hasValidConfig =
  SUPABASE_URL.length > 0 &&
  SUPABASE_ANON_KEY.length > 0 &&
  !SUPABASE_ANON_KEY.includes('your-supabase-anon-key');

function createSafeSupabaseClient(): SupabaseClient | null {
  if (!hasValidConfig) return null;
  try {
    return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      realtime: {
        params: {
          eventsPerSecond: 25,
        },
      },
    });
  } catch (err) {
    console.warn('[Pocket GP Supabase] Failed to initialize client; falling back to Solo Practice:', err);
    return null;
  }
}

export const supabase: SupabaseClient | null = createSafeSupabaseClient();
export const isSupabaseConfigured: boolean = supabase !== null;

const LOCAL_LB_KEY = 'pocket_gp_local_leaderboard_v1';

function readLocalLeaderboard(): LeaderboardRow[] {
  try {
    const raw = localStorage.getItem(LOCAL_LB_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LeaderboardRow[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalLeaderboard(rows: LeaderboardRow[]): void {
  try {
    localStorage.setItem(LOCAL_LB_KEY, JSON.stringify(rows.slice(0, 100)));
  } catch {
    // Ignore storage quota errors
  }
}

export async function saveRaceResultToLeaderboard(
  row: LeaderboardRow,
  tuning: TuningConfig
): Promise<{ savedRemote: boolean; error?: string }> {
  const local = readLocalLeaderboard();
  local.push({ ...row, created_at: new Date().toISOString() });
  writeLocalLeaderboard(local);

  if (!supabase) {
    return { savedRemote: false };
  }

  try {
    const { error } = await supabase.from('leaderboard').insert({
      player_name: row.player_name.trim().slice(0, 24),
      kart_color: row.kart_color,
      room_code: row.room_code,
      points: row.points,
      finish_position: row.finish_position,
      total_time_ms: Math.round(row.total_time_ms),
      best_lap_ms: Math.round(row.best_lap_ms),
      got_fastest_lap: row.got_fastest_lap,
      tuning,
    });
    if (error) {
      console.warn('[Pocket GP Leaderboard] Insert failed:', error.message);
      return { savedRemote: false, error: error.message };
    }
    return { savedRemote: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.warn('[Pocket GP Leaderboard] Network error:', msg);
    return { savedRemote: false, error: msg };
  }
}

export async function fetchAllTimeLeaderboard(
  mode: 'points' | 'fastest_lap',
  limit = 20
): Promise<{ rows: LeaderboardRow[]; source: 'supabase' | 'local' }> {
  if (supabase) {
    try {
      let query = supabase
        .from('leaderboard')
        .select('id, player_name, kart_color, room_code, points, finish_position, total_time_ms, best_lap_ms, got_fastest_lap, created_at')
        .limit(limit);

      if (mode === 'points') {
        query = query.order('points', { ascending: false }).order('total_time_ms', { ascending: true });
      } else {
        query = query.order('best_lap_ms', { ascending: true });
      }

      const { data, error } = await query;
      if (!error && data) {
        return { rows: data as LeaderboardRow[], source: 'supabase' };
      }
      if (error) {
        console.warn('[Pocket GP Leaderboard] Fetch error, falling back to local:', error.message);
      }
    } catch (err) {
      console.warn('[Pocket GP Leaderboard] Fetch exception:', err);
    }
  }

  const local = readLocalLeaderboard();
  const sorted = [...local].sort((a, b) =>
    mode === 'points'
      ? b.points - a.points || a.total_time_ms - b.total_time_ms
      : a.best_lap_ms - b.best_lap_ms
  );
  return { rows: sorted.slice(0, limit), source: 'local' };
}
