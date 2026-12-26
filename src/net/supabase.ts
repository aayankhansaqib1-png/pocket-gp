import { createClient, type SupabaseClient } from '@supabase/supabase-js';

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
