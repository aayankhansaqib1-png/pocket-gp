import { supabase } from './supabase';

export const DEFAULT_TRACK_NAME = 'Grand Prix Circuit';

export interface OnlineRaceResultInput {
  driver_name: string;
  livery_color: string;
  room_code: string;
  track_name?: string;
  finish_position: number;
  total_players: number;
  total_race_time_ms: number;
  best_lap_ms: number;
  top_speed_kmh: number;
}

export interface OnlineRaceResultRow {
  id: string;
  driver_name: string;
  livery_color: string;
  room_code: string;
  track_name: string;
  finish_position: number;
  total_players: number;
  total_race_time_ms: number;
  best_lap_ms: number;
  top_speed_kmh: number;
  created_at: string;
}

export interface OnlineChampionRow {
  driver_name: string;
  livery_color: string;
  wins: number;
  fastest_win_ms: number;
  last_win_at: string;
}

export interface OnlineWinnersData {
  champions: OnlineChampionRow[];
  recentWinners: OnlineRaceResultRow[];
}

export interface OnlineLeaderboardResult<T> {
  data: T;
  online: boolean;
  error?: string;
}

export interface SubmitOnlineRaceOptions {
  /** Guard against submitting Solo Practice runs */
  isSolo?: boolean;
  /** Unique per-race token to prevent duplicate submissions for the same race finish */
  raceSessionId?: string;
}

export interface SubmitOnlineRaceOutcome {
  submitted: boolean;
  duplicate?: boolean;
  skippedSolo?: boolean;
  isPersonalBest?: boolean;
  globalRank?: number | null;
  error?: string;
}

const TABLE_NAME = 'online_race_results';
const SELECT_COLUMNS =
  'id, driver_name, livery_color, room_code, track_name, finish_position, total_players, total_race_time_ms, best_lap_ms, top_speed_kmh, created_at';

// Per-race duplicate submission guard
let currentRaceSubmitted = false;
const submittedRaceSessionIds = new Set<string>();

/**
 * Call whenever a new race begins so the next finish is eligible for submission.
 */
export function resetOnlineRaceSubmissionGuard(): void {
  currentRaceSubmitted = false;
}

/**
 * Insert a completed online multiplayer race result into Supabase `public.online_race_results`.
 * - Never submits Solo Practice runs.
 * - Prevents duplicate submissions for the same race finish.
 */
export async function submitOnlineRaceResult(
  result: OnlineRaceResultInput,
  options: SubmitOnlineRaceOptions = {}
): Promise<SubmitOnlineRaceOutcome> {
  const roomCode = (result.room_code ?? '').trim().toUpperCase();
  if (options.isSolo || !roomCode || roomCode === 'SOLO') {
    return { submitted: false, skippedSolo: true };
  }

  const raceKey = options.raceSessionId?.trim();
  if (raceKey) {
    if (submittedRaceSessionIds.has(raceKey)) {
      return { submitted: false, duplicate: true };
    }
  } else if (currentRaceSubmitted) {
    return { submitted: false, duplicate: true };
  }

  if (!supabase) {
    return { submitted: false, error: 'Online leaderboard is currently unavailable (Supabase not configured).' };
  }

  const driverName = result.driver_name.trim().slice(0, 24) || 'Driver';
  const totalTimeMs = Math.max(1, Math.round(result.total_race_time_ms));
  const bestLapMs = Math.max(1, Math.round(result.best_lap_ms));
  const topSpeedKmh = Math.max(0, Math.min(350, Math.round(result.top_speed_kmh)));
  const totalPlayers = Math.max(1, Math.round(result.total_players));
  const finishPosition = Math.max(1, Math.min(totalPlayers, Math.round(result.finish_position)));
  const trackName = (result.track_name ?? DEFAULT_TRACK_NAME).trim() || DEFAULT_TRACK_NAME;
  const liveryColor = result.livery_color || '#0e5fd8';

  // Mark submitted before awaiting network so concurrent finish callbacks cannot double-insert
  currentRaceSubmitted = true;
  if (raceKey) {
    submittedRaceSessionIds.add(raceKey);
  }

  try {
    // Check driver's previous best online race time to detect a New Personal Best!
    let isPersonalBest = false;
    try {
      const { data: prevBest } = await supabase
        .from(TABLE_NAME)
        .select('total_race_time_ms')
        .ilike('driver_name', driverName)
        .order('total_race_time_ms', { ascending: true })
        .limit(1);

      if (!prevBest || prevBest.length === 0 || totalTimeMs < prevBest[0].total_race_time_ms) {
        isPersonalBest = true;
      }
    } catch {
      // Non-fatal: still submit the race result
    }

    const { error } = await supabase.from(TABLE_NAME).insert({
      driver_name: driverName,
      livery_color: liveryColor,
      room_code: roomCode.slice(0, 12),
      track_name: trackName,
      finish_position: finishPosition,
      total_players: totalPlayers,
      total_race_time_ms: totalTimeMs,
      best_lap_ms: bestLapMs,
      top_speed_kmh: topSpeedKmh,
    });

    if (error) {
      // Allow retry if the insert itself failed
      currentRaceSubmitted = false;
      if (raceKey) submittedRaceSessionIds.delete(raceKey);
      console.warn('[Pocket GP Global Leaderboard] Insert failed:', error.message);
      return { submitted: false, error: error.message };
    }

    // Compute approximate all-time global rank for this finish time
    let globalRank: number | null = null;
    try {
      const { count } = await supabase
        .from(TABLE_NAME)
        .select('id', { count: 'exact', head: true })
        .lt('total_race_time_ms', totalTimeMs);
      if (typeof count === 'number') {
        globalRank = count + 1;
      }
    } catch {
      // Non-fatal
    }

    return {
      submitted: true,
      isPersonalBest,
      globalRank,
    };
  } catch (err) {
    currentRaceSubmitted = false;
    if (raceKey) submittedRaceSessionIds.delete(raceKey);
    const msg = err instanceof Error ? err.message : 'Network error';
    console.warn('[Pocket GP Global Leaderboard] Network error:', msg);
    return { submitted: false, error: msg };
  }
}

/**
 * Fetch top all-time fastest completed online races ordered by `total_race_time_ms ASC`.
 * Keeps each driver's single fastest online race run so the global board stays competitive.
 */
export async function fetchTopOnlineRaceTimes(
  limit = 25
): Promise<OnlineLeaderboardResult<OnlineRaceResultRow[]>> {
  if (!supabase) {
    return {
      data: [],
      online: false,
      error: 'Global leaderboard is offline — Supabase is not configured.',
    };
  }

  try {
    const fetchLimit = Math.min(250, Math.max(limit * 4, 80));
    const { data, error } = await supabase
      .from(TABLE_NAME)
      .select(SELECT_COLUMNS)
      .gt('total_race_time_ms', 0)
      .order('total_race_time_ms', { ascending: true })
      .limit(fetchLimit);

    if (error) {
      console.warn('[Pocket GP Global Leaderboard] fetchTopOnlineRaceTimes error:', error.message);
      return { data: [], online: false, error: error.message };
    }

    const rows = (data ?? []) as OnlineRaceResultRow[];
    const bestByDriver = new Map<string, OnlineRaceResultRow>();
    for (const row of rows) {
      const key = row.driver_name.trim().toLowerCase();
      if (!bestByDriver.has(key)) {
        bestByDriver.set(key, row);
        if (bestByDriver.size >= limit) break;
      }
    }

    return {
      data: Array.from(bestByDriver.values()),
      online: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    console.warn('[Pocket GP Global Leaderboard] fetchTopOnlineRaceTimes exception:', msg);
    return { data: [], online: false, error: msg };
  }
}

/**
 * Fetch all-time online race winners (`finish_position = 1`), returning:
 * - `champions`: grouped by `driver_name` with total wins + fastest winning time
 * - `recentWinners`: most recent online race winners with winning time and date
 */
export async function fetchOnlineWinners(
  limit = 30
): Promise<OnlineLeaderboardResult<OnlineWinnersData>> {
  if (!supabase) {
    return {
      data: { champions: [], recentWinners: [] },
      online: false,
      error: 'Global leaderboard is offline — Supabase is not configured.',
    };
  }

  try {
    const fetchLimit = Math.min(500, Math.max(limit * 6, 180));
    const { data, error } = await supabase
      .from(TABLE_NAME)
      .select(SELECT_COLUMNS)
      .eq('finish_position', 1)
      .order('created_at', { ascending: false })
      .limit(fetchLimit);

    if (error) {
      console.warn('[Pocket GP Global Leaderboard] fetchOnlineWinners error:', error.message);
      return { data: { champions: [], recentWinners: [] }, online: false, error: error.message };
    }

    const rows = (data ?? []) as OnlineRaceResultRow[];
    const recentWinners = rows.slice(0, limit);

    const champMap = new Map<string, OnlineChampionRow>();
    for (const row of rows) {
      const key = row.driver_name.trim().toLowerCase();
      const existing = champMap.get(key);
      if (!existing) {
        champMap.set(key, {
          driver_name: row.driver_name,
          livery_color: row.livery_color,
          wins: 1,
          fastest_win_ms: row.total_race_time_ms,
          last_win_at: row.created_at,
        });
      } else {
        existing.wins += 1;
        if (row.total_race_time_ms < existing.fastest_win_ms) {
          existing.fastest_win_ms = row.total_race_time_ms;
        }
      }
    }

    const champions = Array.from(champMap.values())
      .sort((a, b) => b.wins - a.wins || a.fastest_win_ms - b.fastest_win_ms)
      .slice(0, limit);

    return {
      data: { champions, recentWinners },
      online: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    console.warn('[Pocket GP Global Leaderboard] fetchOnlineWinners exception:', msg);
    return { data: { champions: [], recentWinners: [] }, online: false, error: msg };
  }
}

/**
 * Fetch all-time fastest single laps set during online races ordered by `best_lap_ms ASC`.
 * Keeps each driver's single fastest online lap.
 */
export async function fetchFastestOnlineLaps(
  limit = 25
): Promise<OnlineLeaderboardResult<OnlineRaceResultRow[]>> {
  if (!supabase) {
    return {
      data: [],
      online: false,
      error: 'Global leaderboard is offline — Supabase is not configured.',
    };
  }

  try {
    const fetchLimit = Math.min(250, Math.max(limit * 4, 80));
    const { data, error } = await supabase
      .from(TABLE_NAME)
      .select(SELECT_COLUMNS)
      .gt('best_lap_ms', 0)
      .order('best_lap_ms', { ascending: true })
      .limit(fetchLimit);

    if (error) {
      console.warn('[Pocket GP Global Leaderboard] fetchFastestOnlineLaps error:', error.message);
      return { data: [], online: false, error: error.message };
    }

    const rows = (data ?? []) as OnlineRaceResultRow[];
    const bestByDriver = new Map<string, OnlineRaceResultRow>();
    for (const row of rows) {
      const key = row.driver_name.trim().toLowerCase();
      if (!bestByDriver.has(key)) {
        bestByDriver.set(key, row);
        if (bestByDriver.size >= limit) break;
      }
    }

    return {
      data: Array.from(bestByDriver.values()),
      online: true,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    console.warn('[Pocket GP Global Leaderboard] fetchFastestOnlineLaps exception:', msg);
    return { data: [], online: false, error: msg };
  }
}
