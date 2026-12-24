import type { RealtimeChannel } from '@supabase/supabase-js';
import type { GamePhase, PlayerMeta, TelemetryPacket, TuningConfig } from '../types';
import { DEFAULT_TUNING } from '../game/tuning';
import { isSupabaseConfigured, supabase } from './supabase';

export interface PhaseChangePayload {
  phase: GamePhase;
  garageEndsAt?: number;
  raceStartAt?: number;
}

export interface FinishPayload {
  id: string;
  name: string;
  color: string;
  totalTimeMs: number;
  bestLapMs: number;
}

export interface MultiplayerCallbacks {
  onPlayersChange: (players: PlayerMeta[]) => void;
  onPhaseChange: (payload: PhaseChangePayload) => void;
  onTelemetry: (packet: TelemetryPacket) => void;
  onRemoteFinish: (payload: FinishPayload) => void;
  onStatusChange: (status: 'offline' | 'connecting' | 'connected' | 'error', detail?: string) => void;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(): string {
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return out;
}

function makePlayerId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().slice(0, 12);
  }
  return 'p_' + Math.random().toString(36).slice(2, 12);
}

export class MultiplayerManager {
  public readonly localId: string;
  public roomCode = 'SOLO';
  public isSolo = true;
  public localPlayer: PlayerMeta;
  public players: PlayerMeta[] = [];

  private channel: RealtimeChannel | null = null;
  private callbacks: MultiplayerCallbacks;
  private lastTelemetrySent = 0;
  private readonly telemetryIntervalMs = 50; // 20 Hz throttled updates

  constructor(callbacks: MultiplayerCallbacks) {
    this.callbacks = callbacks;
    this.localId = makePlayerId();
    this.localPlayer = {
      id: this.localId,
      name: 'Driver',
      color: '#0e5fd8',
      isHost: true,
      ready: false,
      spawnIndex: 0,
      tuning: { ...DEFAULT_TUNING },
      joinedAt: Date.now(),
    };
    this.players = [this.localPlayer];
  }

  public get canUseMultiplayer(): boolean {
    return isSupabaseConfigured && supabase !== null;
  }

  public get isHost(): boolean {
    return this.localPlayer.isHost;
  }

  public startSolo(name: string, color: string): void {
    void this.leaveRoom();
    this.isSolo = true;
    this.roomCode = 'SOLO';
    this.localPlayer = {
      id: this.localId,
      name: name.trim() || 'Driver',
      color,
      isHost: true,
      ready: false,
      spawnIndex: 0,
      tuning: { ...this.localPlayer.tuning },
      joinedAt: Date.now(),
    };
    this.players = [this.localPlayer];
    this.callbacks.onStatusChange('offline', 'Solo Practice');
    this.callbacks.onPlayersChange(this.players);
  }

  public async joinOrCreateRoom(
    roomCodeInput: string,
    name: string,
    color: string,
    isCreator: boolean
  ): Promise<boolean> {
    if (!supabase) {
      this.startSolo(name, color);
      return false;
    }

    await this.leaveRoom();

    const cleanCode = roomCodeInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    this.roomCode = cleanCode.length === 4 ? cleanCode : generateRoomCode();
    this.isSolo = false;

    this.localPlayer = {
      id: this.localId,
      name: name.trim().slice(0, 20) || 'Driver',
      color,
      isHost: isCreator,
      ready: false,
      spawnIndex: 0,
      tuning: { ...this.localPlayer.tuning },
      joinedAt: Date.now() - (isCreator ? 10000 : 0),
    };

    this.callbacks.onStatusChange('connecting', `Room ${this.roomCode}`);

    const ch = supabase.channel(`pocket-gp-room-${this.roomCode}`, {
      config: {
        presence: { key: this.localId },
        broadcast: { self: false },
      },
    });

    ch.on('presence', { event: 'sync' }, () => {
      this.handlePresenceSync(ch);
    });

    ch.on('broadcast', { event: 'phase_change' }, ({ payload }) => {
      if (payload) {
        this.callbacks.onPhaseChange(payload as PhaseChangePayload);
      }
    });

    ch.on('broadcast', { event: 'telemetry' }, ({ payload }) => {
      if (payload) {
        this.callbacks.onTelemetry(payload as TelemetryPacket);
      }
    });

    ch.on('broadcast', { event: 'finish' }, ({ payload }) => {
      if (payload) {
        this.callbacks.onRemoteFinish(payload as FinishPayload);
      }
    });

    this.channel = ch;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      ch.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          await ch.track(this.localPlayer);
          this.callbacks.onStatusChange('connected', `Room ${this.roomCode}`);
          if (!settled) {
            settled = true;
            resolve(true);
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          this.callbacks.onStatusChange('error', 'Realtime connection failed');
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }
      });
    });
  }

  private handlePresenceSync(ch: RealtimeChannel): void {
    const state = ch.presenceState<PlayerMeta>();
    const list: PlayerMeta[] = [];

    for (const key of Object.keys(state)) {
      const entries = state[key];
      if (entries && entries.length > 0) {
        const latest = entries[entries.length - 1];
        list.push({ ...latest });
      }
    }

    // Sort deterministically by join timestamp then id so spawn slots & host are identical for all clients
    list.sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));

    list.forEach((p, idx) => {
      p.isHost = idx === 0;
      p.spawnIndex = idx % 12;
      if (p.id === this.localId) {
        this.localPlayer.isHost = p.isHost;
        this.localPlayer.spawnIndex = p.spawnIndex;
      }
    });

    this.players = list.length > 0 ? list : [this.localPlayer];
    this.callbacks.onPlayersChange(this.players);
  }

  public async updateLocalMeta(patch: Partial<Pick<PlayerMeta, 'name' | 'color' | 'ready' | 'tuning'>>): Promise<void> {
    this.localPlayer = {
      ...this.localPlayer,
      ...patch,
      tuning: patch.tuning ? { ...patch.tuning } : this.localPlayer.tuning,
    };

    // Update local copy in roster immediately
    this.players = this.players.map((p) => (p.id === this.localId ? { ...this.localPlayer } : p));
    this.callbacks.onPlayersChange(this.players);

    if (this.channel && !this.isSolo) {
      await this.channel.track(this.localPlayer);
    }
  }

  public async broadcastPhaseChange(payload: PhaseChangePayload): Promise<void> {
    if (this.channel && !this.isSolo) {
      await this.channel.send({
        type: 'broadcast',
        event: 'phase_change',
        payload,
      });
    }
  }

  public sendTelemetry(packet: TelemetryPacket): void {
    if (!this.channel || this.isSolo) return;
    const now = performance.now();
    if (now - this.lastTelemetrySent < this.telemetryIntervalMs) return;
    this.lastTelemetrySent = now;

    void this.channel.send({
      type: 'broadcast',
      event: 'telemetry',
      payload: packet,
    });
  }

  public async broadcastFinish(payload: FinishPayload): Promise<void> {
    if (!this.channel || this.isSolo) return;
    await this.channel.send({
      type: 'broadcast',
      event: 'finish',
      payload,
    });
  }

  public async leaveRoom(): Promise<void> {
    if (this.channel && supabase) {
      try {
        await this.channel.untrack();
        await supabase.removeChannel(this.channel);
      } catch {
        // Ignore cleanup errors
      }
      this.channel = null;
    }
  }
}
