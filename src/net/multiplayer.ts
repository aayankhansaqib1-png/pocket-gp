import type { RealtimeChannel } from '@supabase/supabase-js';
import type {
  ChatMessage,
  GamePhase,
  PlayerMeta,
  RoomToastEvent,
  SessionFormat,
  TelemetryPacket,
  TuningConfig,
} from '../types';
import { DEFAULT_TUNING } from '../game/tuning';
import { isSupabaseConfigured, supabase } from './supabase';

export interface PhaseChangePayload {
  phase: GamePhase;
  sessionFormat?: SessionFormat;
  garageEndsAt?: number;
  qualiEndsAt?: number;
  qualiResultsEndsAt?: number;
  gridOrder?: string[];
  raceStartAt?: number;
}

export interface QualiLapPayload {
  id: string;
  name: string;
  color: string;
  bestLapMs: number;
  completedLaps: number;
  sectors?: number[];
}

export interface FinishPayload {
  id: string;
  name: string;
  color: string;
  totalTimeMs: number;
  bestLapMs: number;
}

export interface SavedSessionState {
  playerId: string;
  roomCode: string;
  isSolo: boolean;
  name: string;
  color: string;
  tuning: TuningConfig;
  phase: GamePhase;
  lap?: number;
  nextCpIndex?: number;
  pos?: [number, number, number];
  yaw?: number;
  updatedAt: number;
}

export interface MultiplayerCallbacks {
  onPlayersChange: (players: PlayerMeta[]) => void;
  onPhaseChange: (payload: PhaseChangePayload) => void;
  onTelemetry: (packet: TelemetryPacket) => void;
  onRemoteFinish: (payload: FinishPayload) => void;
  onQualiLap: (payload: QualiLapPayload) => void;
  onChatMessage: (message: ChatMessage) => void;
  onRoomToast: (event: RoomToastEvent) => void;
  onStatusChange: (status: 'offline' | 'connecting' | 'connected' | 'error', detail?: string) => void;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_KEY = 'pocket_gp_active_session_v1';
const GRACE_PERIOD_MS = 60_000;

export function generateRoomCode(): string {
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  return out;
}

function getOrCreateSessionPlayerId(): string {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedSessionState>;
      if (parsed.playerId && typeof parsed.playerId === 'string') {
        return parsed.playerId;
      }
    }
  } catch {
    // Ignore storage errors
  }
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().slice(0, 12);
  }
  return 'p_' + Math.random().toString(36).slice(2, 12);
}

export function saveActiveSession(state: SavedSessionState): void {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadActiveSession(): SavedSessionState | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedSessionState;
    if (!parsed || typeof parsed.roomCode !== 'string') return null;
    // Discard sessions older than 20 minutes
    if (Date.now() - (parsed.updatedAt ?? 0) > 20 * 60 * 1000) return null;
    return parsed;
  } catch {
    return null;
  }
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

  // 60-second background grace period tracking for remote players
  private knownPlayers = new Map<string, PlayerMeta>();
  private graceTimers = new Map<string, number>();
  private explicitlyLeft = new Set<string>();
  private initialSyncCompleted = false;
  private reconnecting = false;

  constructor(callbacks: MultiplayerCallbacks) {
    this.callbacks = callbacks;
    this.localId = getOrCreateSessionPlayerId();
    this.localPlayer = {
      id: this.localId,
      name: 'Driver',
      color: '#0e5fd8',
      isHost: true,
      ready: false,
      away: false,
      spawnIndex: 0,
      tuning: { ...DEFAULT_TUNING },
      joinedAt: Date.now(),
    };
    this.players = [this.localPlayer];

    // Auto-reconnect seamlessly when a mobile player returns from background / lock screen
    const handleForegroundReturn = () => {
      if (document.visibilityState === 'visible') {
        void this.reconnectIfNeeded();
      }
    };
    document.addEventListener('visibilitychange', handleForegroundReturn);
    window.addEventListener('pageshow', () => void this.reconnectIfNeeded());
    window.addEventListener('focus', () => void this.reconnectIfNeeded());
  }

  public get canUseMultiplayer(): boolean {
    return isSupabaseConfigured && supabase !== null;
  }

  public get isHost(): boolean {
    return this.localPlayer.isHost;
  }

  private clearAllGraceTimers(): void {
    for (const timerId of this.graceTimers.values()) {
      window.clearTimeout(timerId);
    }
    this.graceTimers.clear();
    this.knownPlayers.clear();
    this.explicitlyLeft.clear();
    this.initialSyncCompleted = false;
  }

  public startSolo(name: string, color: string): void {
    void this.leaveRoom(false);
    this.isSolo = true;
    this.roomCode = 'SOLO';
    this.localPlayer = {
      id: this.localId,
      name: name.trim() || 'Driver',
      color,
      isHost: true,
      ready: false,
      away: false,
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
    isCreator: boolean,
    preserveJoinTime = false
  ): Promise<boolean> {
    if (!supabase) {
      this.startSolo(name, color);
      return false;
    }

    await this.teardownChannelOnly();
    if (!preserveJoinTime) {
      this.clearAllGraceTimers();
    }

    const cleanCode = roomCodeInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    this.roomCode = cleanCode.length === 4 ? cleanCode : generateRoomCode();
    this.isSolo = false;

    this.localPlayer = {
      id: this.localId,
      name: name.trim().slice(0, 20) || 'Driver',
      color,
      isHost: preserveJoinTime ? this.localPlayer.isHost : isCreator,
      ready: preserveJoinTime ? this.localPlayer.ready : false,
      away: false,
      spawnIndex: this.localPlayer.spawnIndex,
      tuning: { ...this.localPlayer.tuning },
      joinedAt: preserveJoinTime ? this.localPlayer.joinedAt : Date.now() - (isCreator ? 10000 : 0),
    };
    this.knownPlayers.set(this.localId, { ...this.localPlayer });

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

    ch.on('broadcast', { event: 'quali_lap' }, ({ payload }) => {
      if (payload) {
        this.callbacks.onQualiLap(payload as QualiLapPayload);
      }
    });

    ch.on('broadcast', { event: 'chat_message' }, ({ payload }) => {
      if (payload) {
        this.callbacks.onChatMessage(payload as ChatMessage);
      }
    });

    ch.on('broadcast', { event: 'player_leave' }, ({ payload }) => {
      if (payload && typeof payload.id === 'string') {
        this.handleExplicitRemoteLeave(payload.id as string);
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
          this.callbacks.onStatusChange('error', 'Reconnecting...');
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }
      });
    });
  }

  /**
   * Automatically restores Supabase Realtime channel & Presence when returning from mobile background.
   */
  public async reconnectIfNeeded(): Promise<void> {
    if (this.isSolo || this.roomCode === 'SOLO' || !supabase || this.reconnecting) return;
    this.reconnecting = true;
    try {
      const state = (this.channel as (RealtimeChannel & { state?: string }) | null)?.state;
      if (this.channel && state === 'joined') {
        await this.channel.track({ ...this.localPlayer, away: false });
        this.callbacks.onStatusChange('connected', `Room ${this.roomCode}`);
      } else {
        await this.joinOrCreateRoom(
          this.roomCode,
          this.localPlayer.name,
          this.localPlayer.color,
          this.localPlayer.isHost,
          true
        );
      }
    } catch {
      // Next foreground/focus event will retry
    } finally {
      this.reconnecting = false;
    }
  }

  private handleExplicitRemoteLeave(remoteId: string): void {
    if (remoteId === this.localId) return;
    this.explicitlyLeft.add(remoteId);

    const timer = this.graceTimers.get(remoteId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.graceTimers.delete(remoteId);
    }

    const removed = this.knownPlayers.get(remoteId);
    if (removed) {
      this.knownPlayers.delete(remoteId);
      this.emitSortedRoster();
      this.callbacks.onRoomToast({
        type: 'leave',
        playerName: removed.name,
        color: removed.color,
      });
    }
  }

  private handlePresenceSync(ch: RealtimeChannel): void {
    const state = ch.presenceState<PlayerMeta>();
    const liveIds = new Set<string>();

    for (const key of Object.keys(state)) {
      const entries = state[key];
      if (!entries || entries.length === 0) continue;
      const latest = { ...entries[entries.length - 1], away: false };
      liveIds.add(latest.id);
      this.explicitlyLeft.delete(latest.id);

      const hadGraceTimer = this.graceTimers.has(latest.id);
      if (hadGraceTimer) {
        // Player returned cleanly within the 60s background grace period — no false join/leave toast!
        window.clearTimeout(this.graceTimers.get(latest.id));
        this.graceTimers.delete(latest.id);
      }

      const wasKnown = this.knownPlayers.has(latest.id);
      this.knownPlayers.set(latest.id, latest);

      if (this.initialSyncCompleted && !wasKnown && !hadGraceTimer && latest.id !== this.localId) {
        this.callbacks.onRoomToast({
          type: 'join',
          playerName: latest.name,
          color: latest.color,
        });
      }
    }

    // Ensure local player is always tracked in knownPlayers
    this.knownPlayers.set(this.localId, { ...this.localPlayer, away: false });
    liveIds.add(this.localId);

    // Any previously known remote player missing from Presence enters a 60s grace period (unless explicit Leave)
    for (const [id, meta] of this.knownPlayers.entries()) {
      if (id === this.localId || liveIds.has(id)) continue;
      if (this.explicitlyLeft.has(id)) {
        this.knownPlayers.delete(id);
        continue;
      }
      if (!this.graceTimers.has(id)) {
        meta.away = true;
        const timerId = window.setTimeout(() => {
          this.graceTimers.delete(id);
          const expired = this.knownPlayers.get(id);
          if (expired && expired.away) {
            this.knownPlayers.delete(id);
            this.emitSortedRoster();
            this.callbacks.onRoomToast({
              type: 'leave',
              playerName: expired.name,
              color: expired.color,
            });
          }
        }, GRACE_PERIOD_MS);
        this.graceTimers.set(id, timerId);
      }
    }

    this.initialSyncCompleted = true;
    this.emitSortedRoster();
  }

  private emitSortedRoster(): void {
    const list = Array.from(this.knownPlayers.values());
    list.sort((a, b) => a.joinedAt - b.joinedAt || a.id.localeCompare(b.id));

    // Elect first active (non-away) player as host; fallback to index 0
    const hostCandidateIdx = list.findIndex((p) => !p.away);
    const hostIdx = hostCandidateIdx >= 0 ? hostCandidateIdx : 0;

    list.forEach((p, idx) => {
      p.isHost = idx === hostIdx;
      p.spawnIndex = idx % 12;
      if (p.id === this.localId) {
        this.localPlayer.isHost = p.isHost;
        this.localPlayer.spawnIndex = p.spawnIndex;
      }
    });

    this.players = list.length > 0 ? list : [this.localPlayer];
    this.callbacks.onPlayersChange(this.players);
  }

  public async updateLocalMeta(
    patch: Partial<Pick<PlayerMeta, 'name' | 'color' | 'ready' | 'tuning'>>
  ): Promise<void> {
    this.localPlayer = {
      ...this.localPlayer,
      ...patch,
      away: false,
      tuning: patch.tuning ? { ...patch.tuning } : this.localPlayer.tuning,
    };

    this.knownPlayers.set(this.localId, { ...this.localPlayer });
    this.players = this.players.map((p) => (p.id === this.localId ? { ...this.localPlayer } : p));
    this.callbacks.onPlayersChange(this.players);

    if (this.channel && !this.isSolo) {
      try {
        await this.channel.track(this.localPlayer);
      } catch {
        // Ignore transient track failure while backgrounded
      }
    }
  }

  public sendChatMessage(rawText: string): ChatMessage | null {
    const text = rawText.trim().slice(0, 140);
    if (!text) return null;

    const msg: ChatMessage = {
      id: `${this.localId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      senderId: this.localId,
      senderName: this.localPlayer.name,
      color: this.localPlayer.color,
      text,
      timestamp: Date.now(),
    };

    // Echo locally immediately
    this.callbacks.onChatMessage(msg);

    if (this.channel && !this.isSolo) {
      void this.channel.send({
        type: 'broadcast',
        event: 'chat_message',
        payload: msg,
      });
    }
    return msg;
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
    if (this.channel && !this.isSolo) {
      await this.channel.send({
        type: 'broadcast',
        event: 'finish',
        payload,
      });
    }
  }

  public async broadcastQualiLap(payload: QualiLapPayload): Promise<void> {
    if (this.channel && !this.isSolo) {
      await this.channel.send({
        type: 'broadcast',
        event: 'quali_lap',
        payload,
      });
    }
  }

  /**
   * Assigns every player's Starting Grid spawnIndex strictly in Qualifying classification order
   * (P1 -> spawnIndex 0 Pole Position, P2 -> spawnIndex 1, ...).
   */
  public applyGridOrder(gridOrder: string[]): void {
    if (!gridOrder || gridOrder.length === 0) return;
    const rankMap = new Map<string, number>();
    gridOrder.forEach((id, idx) => rankMap.set(id, idx));

    let nextExtra = gridOrder.length;
    for (const p of this.players) {
      const slot = rankMap.has(p.id) ? (rankMap.get(p.id) as number) : nextExtra++;
      p.spawnIndex = slot % 12;
      const kp = this.knownPlayers.get(p.id);
      if (kp) kp.spawnIndex = p.spawnIndex;
      if (p.id === this.localId) {
        this.localPlayer.spawnIndex = p.spawnIndex;
      }
    }
    this.callbacks.onPlayersChange(this.players);
  }

  private async teardownChannelOnly(): Promise<void> {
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

  public async leaveRoom(explicit = true): Promise<void> {
    if (explicit && this.channel && !this.isSolo) {
      try {
        await this.channel.send({
          type: 'broadcast',
          event: 'player_leave',
          payload: { id: this.localId },
        });
      } catch {
        // Ignore broadcast errors during exit
      }
    }
    await this.teardownChannelOnly();
    this.clearAllGraceTimers();
  }
}
