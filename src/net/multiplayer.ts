import type { RealtimeChannel } from '@supabase/supabase-js';
import type {
  AuthoritativePhase,
  AuthoritativeRoomState,
  ChatMessage,
  ConnectionSyncState,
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
  onPlayerRemoved?: (playerId: string) => void;
  onRoomStateSync: (state: AuthoritativeRoomState, isNewVersion: boolean) => void;
  onHostFailover?: (state: AuthoritativeRoomState) => void;
  onTelemetry: (packet: TelemetryPacket) => void;
  onRemoteFinish: (payload: FinishPayload) => void;
  onQualiLap: (payload: QualiLapPayload) => void;
  onChatMessage: (message: ChatMessage) => void;
  onRoomToast: (event: RoomToastEvent) => void;
  onStatusChange: (status: ConnectionSyncState, detail?: string) => void;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_KEY = 'pocket_gp_active_session_v1';
const GRACE_PERIOD_MS = 60_000;
const ROOM_STATE_HEARTBEAT_MS = 1_500;
const PHASE_BURST_DELAYS_MS = [0, 250, 700] as const;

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
  public syncState: ConnectionSyncState = 'offline';

  public authoritativeState: AuthoritativeRoomState;

  private channel: RealtimeChannel | null = null;
  private callbacks: MultiplayerCallbacks;

  // 20 Hz telemetry rate limiting + stationary dedup
  private lastTelemetrySent = 0;
  private readonly telemetryIntervalMs = 50; // 20 Hz
  private readonly stationaryIntervalMs = 400;
  private lastSentX = NaN;
  private lastSentZ = NaN;
  private lastSentYaw = NaN;
  private lastSentLap = -1;
  private lastSentSector = -1;

  // Authoritative room-state sync timers & deduplication
  private heartbeatHandle: number | null = null;
  private burstHandles: number[] = [];
  private lastSeenPhaseVersion = 0;
  private clockOffsetMs = 0;
  private hasClockOffset = false;

  // 60-second background grace period tracking for remote players
  private knownPlayers = new Map<string, PlayerMeta>();
  private graceTimers = new Map<string, number>();
  private explicitlyLeft = new Set<string>();
  private initialSyncCompleted = false;
  private reconnecting = false;
  private lockedGridOrder: string[] = [];

  constructor(callbacks: MultiplayerCallbacks) {
    this.callbacks = callbacks;
    this.localId = getOrCreateSessionPlayerId();
    this.localPlayer = {
      id: this.localId,
      name: 'Driver',
      driverName: 'Driver',
      color: '#0e5fd8',
      livery: '#0e5fd8',
      isCreator: true,
      isHost: true,
      ready: false,
      isReady: false,
      readyPhaseVersion: 0,
      away: false,
      spawnIndex: 0,
      tuning: { ...DEFAULT_TUNING },
      setup: { ...DEFAULT_TUNING },
      joinedAt: Date.now(),
    };
    this.authoritativeState = {
      phase: 'lobby',
      phaseVersion: 0,
      phaseStartedAt: Date.now(),
      countdownEndAt: 0,
      sessionFormat: 'quali_race',
      gridOrder: [],
      hostId: this.localId,
    };
    this.players = [this.localPlayer];

    // Auto-reconnect & request authoritative room_state_sync when returning from background / network drop
    const handleForegroundReturn = () => {
      if (document.visibilityState === 'visible') {
        void this.reconnectIfNeeded();
      }
    };
    document.addEventListener('visibilitychange', handleForegroundReturn);
    window.addEventListener('pageshow', () => void this.reconnectIfNeeded());
    window.addEventListener('focus', () => void this.reconnectIfNeeded());
    window.addEventListener('online', () => void this.reconnectIfNeeded());
    window.addEventListener('offline', () => {
      if (!this.isSolo) {
        this.setSyncState('reconnecting', 'Reconnecting...');
      }
    });
  }

  public get canUseMultiplayer(): boolean {
    return isSupabaseConfigured && supabase !== null;
  }

  public get isHost(): boolean {
    return this.localPlayer.isHost;
  }

  public isPlayerActiveOrKnown(playerId: string): boolean {
    if (playerId === this.localId) return true;
    if (this.explicitlyLeft.has(playerId)) return false;
    return this.knownPlayers.has(playerId);
  }

  public getActivePlayers(): PlayerMeta[] {
    return this.players.filter((p) => !p.away);
  }

  /**
   * Ready counts strictly across connected (non-away) Presence players for the current phaseVersion
   * so dropped players never freeze ready checks and previous-race ready flags never leak on rematch.
   */
  public getReadySummary(): { ready: number; total: number; allReady: boolean } {
    const active = this.getActivePlayers();
    const total = active.length;
    const currentVer = this.authoritativeState.phaseVersion;
    const ready = active.filter(
      (p) => p.ready && (this.isSolo || currentVer === 0 || (p.readyPhaseVersion ?? 0) === currentVer)
    ).length;
    return {
      ready,
      total,
      allReady: total > 0 && ready === total,
    };
  }

  private setSyncState(state: ConnectionSyncState, detail?: string): void {
    this.syncState = state;
    this.callbacks.onStatusChange(state, detail);
  }

  private clearBurstTimers(): void {
    for (const h of this.burstHandles) {
      window.clearTimeout(h);
    }
    this.burstHandles = [];
  }

  private stopRoomStateHeartbeat(): void {
    this.clearBurstTimers();
    if (this.heartbeatHandle !== null) {
      window.clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private startRoomStateHeartbeat(): void {
    if (this.isSolo || !this.isHost) return;
    if (this.heartbeatHandle !== null) return;
    this.heartbeatHandle = window.setInterval(() => {
      if (!this.isSolo && this.isHost && this.channel) {
        this.broadcastRoomStateSnapshot();
      }
    }, ROOM_STATE_HEARTBEAT_MS);
  }

  private clearAllGraceTimers(): void {
    for (const timerId of this.graceTimers.values()) {
      window.clearTimeout(timerId);
    }
    this.graceTimers.clear();
    this.knownPlayers.clear();
    this.explicitlyLeft.clear();
    this.initialSyncCompleted = false;
    this.lockedGridOrder = [];
  }

  private buildPresencePayload(): PlayerMeta {
    const payload: PlayerMeta = {
      id: this.localId,
      name: this.localPlayer.name,
      driverName: this.localPlayer.name,
      color: this.localPlayer.color,
      livery: this.localPlayer.color,
      isCreator: Boolean(this.localPlayer.isCreator),
      isHost: this.localPlayer.isHost,
      ready: this.localPlayer.ready,
      isReady: this.localPlayer.ready,
      readyPhaseVersion: this.localPlayer.readyPhaseVersion ?? 0,
      away: false,
      spawnIndex: this.localPlayer.spawnIndex,
      tuning: { ...this.localPlayer.tuning },
      setup: { ...this.localPlayer.tuning },
      joinedAt: this.localPlayer.joinedAt,
    };
    if (this.localPlayer.isHost) {
      payload.roomState = {
        ...this.authoritativeState,
        hostId: this.localId,
        sentAt: Date.now(),
      };
    }
    return payload;
  }

  private async trackLocalPresence(): Promise<void> {
    if (!this.channel || this.isSolo) return;
    try {
      await this.channel.track(this.buildPresencePayload());
    } catch {
      // Ignore transient track failure while backgrounded or reconnecting
    }
  }

  private broadcastRoomStateSnapshot(): void {
    if (!this.channel || this.isSolo || !this.isHost) return;
    const payload: AuthoritativeRoomState = {
      ...this.authoritativeState,
      hostId: this.localId,
      sentAt: Date.now(),
    };
    void this.channel.send({
      type: 'broadcast',
      event: 'room_state_sync',
      payload,
    });
  }

  public requestRoomStateSync(): void {
    if (!this.channel || this.isSolo) return;
    void this.channel.send({
      type: 'broadcast',
      event: 'room_state_request',
      payload: { requesterId: this.localId, sentAt: Date.now() },
    });
  }

  /**
   * Host-authoritative phase transition:
   * 1) Increments phaseVersion and stores full roomState in Host Supabase Presence metadata.
   * 2) Broadcasts 3 burst snapshots at 0ms, 250ms, and 700ms (deduplicated by phaseVersion).
   * 3) Keeps 1.5s periodic heartbeat running so late/lagging/backgrounded clients catch up immediately.
   */
  public async publishAuthoritativePhase(opts: {
    phase: AuthoritativePhase;
    gridStage?: 'quali_results' | 'countdown';
    phaseStartedAt?: number;
    countdownEndAt?: number;
    sessionFormat: SessionFormat;
    gridOrder?: string[];
    raceSessionId?: string;
  }): Promise<AuthoritativeRoomState> {
    const now = Date.now();
    const nextVersion = Math.max(this.lastSeenPhaseVersion, this.authoritativeState.phaseVersion) + 1;
    const nextGrid = opts.gridOrder ? [...opts.gridOrder] : [...this.authoritativeState.gridOrder];

    const state: AuthoritativeRoomState = {
      phase: opts.phase,
      gridStage: opts.gridStage,
      phaseVersion: nextVersion,
      phaseStartedAt: opts.phaseStartedAt ?? now,
      countdownEndAt: opts.countdownEndAt ?? 0,
      sessionFormat: opts.sessionFormat,
      gridOrder: nextGrid,
      hostId: this.localId,
      raceSessionId: opts.raceSessionId ?? this.authoritativeState.raceSessionId,
      sentAt: now,
    };

    this.authoritativeState = state;
    this.lastSeenPhaseVersion = nextVersion;
    if (nextGrid.length > 0) {
      this.lockedGridOrder = nextGrid;
      this.applyGridOrder(nextGrid);
    }

    if (!this.isSolo && this.isHost) {
      this.startRoomStateHeartbeat();
      await this.trackLocalPresence();

      // 3 burst sends at 0ms, 250ms, and 700ms
      this.clearBurstTimers();
      for (const delay of PHASE_BURST_DELAYS_MS) {
        if (delay === 0) {
          this.broadcastRoomStateSnapshot();
        } else {
          const h = window.setTimeout(() => {
            if (!this.isSolo && this.isHost && this.authoritativeState.phaseVersion === nextVersion) {
              this.broadcastRoomStateSnapshot();
            }
          }, delay);
          this.burstHandles.push(h);
        }
      }
    }

    return state;
  }

  /**
   * Update sessionFormat in lobby without forcing a screen transition.
   */
  public async updateAuthoritativeFormat(sessionFormat: SessionFormat): Promise<void> {
    this.authoritativeState = {
      ...this.authoritativeState,
      sessionFormat,
      sentAt: Date.now(),
    };
    if (!this.isSolo && this.isHost) {
      await this.trackLocalPresence();
      this.broadcastRoomStateSnapshot();
    }
  }

  private normalizeIncomingRoomState(raw: AuthoritativeRoomState): AuthoritativeRoomState {
    let offset = this.clockOffsetMs;
    if (typeof raw.sentAt === 'number' && Number.isFinite(raw.sentAt)) {
      const sampleOffset = Date.now() - raw.sentAt;
      if (Math.abs(sampleOffset) < 120) {
        // Negligible skew; avoid introducing noise
        offset = this.hasClockOffset ? this.clockOffsetMs * 0.7 : 0;
      } else {
        // Clamp extreme bogus clock offsets to +-30 minutes, smooth gently
        const clamped = Math.max(-1_800_000, Math.min(1_800_000, sampleOffset));
        offset = this.hasClockOffset ? this.clockOffsetMs * 0.65 + clamped * 0.35 : clamped;
      }
      this.clockOffsetMs = offset;
      this.hasClockOffset = true;
    }

    const adjStart = raw.phaseStartedAt > 0 ? Math.round(raw.phaseStartedAt + offset) : Date.now();
    const adjEnd = raw.countdownEndAt > 0 ? Math.round(raw.countdownEndAt + offset) : 0;

    return {
      phase: raw.phase,
      gridStage: raw.gridStage,
      phaseVersion: raw.phaseVersion,
      phaseStartedAt: adjStart,
      countdownEndAt: adjEnd,
      sessionFormat: raw.sessionFormat ?? 'quali_race',
      gridOrder: Array.isArray(raw.gridOrder) ? [...raw.gridOrder] : [],
      hostId: raw.hostId,
      raceSessionId: raw.raceSessionId,
      sentAt: raw.sentAt,
    };
  }

  private ingestAuthoritativeRoomState(raw: AuthoritativeRoomState): void {
    if (this.isSolo || !raw || typeof raw.phaseVersion !== 'number' || !raw.phase) return;
    // Ignore stale versions
    if (raw.phaseVersion < this.lastSeenPhaseVersion) return;
    // Ignore our own host state echoed back
    if (this.isHost && raw.hostId === this.localId && raw.phaseVersion <= this.lastSeenPhaseVersion) {
      return;
    }

    const isNewVersion = raw.phaseVersion > this.lastSeenPhaseVersion;
    const normalized = this.normalizeIncomingRoomState(raw);

    this.lastSeenPhaseVersion = normalized.phaseVersion;
    this.authoritativeState = normalized;

    if (normalized.gridOrder.length > 0) {
      this.lockedGridOrder = normalized.gridOrder;
      this.applyGridOrder(normalized.gridOrder);
    }

    this.callbacks.onRoomStateSync(normalized, isNewVersion);
  }

  public startSolo(name: string, color: string): void {
    void this.leaveRoom(false);
    this.isSolo = true;
    this.roomCode = 'SOLO';
    this.lastSeenPhaseVersion = 0;
    this.hasClockOffset = false;
    this.clockOffsetMs = 0;
    this.localPlayer = {
      id: this.localId,
      name: name.trim() || 'Driver',
      driverName: name.trim() || 'Driver',
      color,
      livery: color,
      isCreator: true,
      isHost: true,
      ready: false,
      isReady: false,
      readyPhaseVersion: 0,
      away: false,
      spawnIndex: 0,
      tuning: { ...this.localPlayer.tuning },
      setup: { ...this.localPlayer.tuning },
      joinedAt: Date.now(),
    };
    this.authoritativeState = {
      phase: 'lobby',
      phaseVersion: 0,
      phaseStartedAt: Date.now(),
      countdownEndAt: 0,
      sessionFormat: this.authoritativeState.sessionFormat,
      gridOrder: [],
      hostId: this.localId,
    };
    this.players = [this.localPlayer];
    this.setSyncState('offline', 'Solo Practice');
    this.callbacks.onPlayersChange(this.players);
  }

  public async joinOrCreateRoom(
    roomCodeInput: string,
    name: string,
    color: string,
    isCreator: boolean,
    preserveSession = false
  ): Promise<boolean> {
    if (!supabase) {
      this.startSolo(name, color);
      return false;
    }

    await this.teardownChannelOnly();
    if (!preserveSession) {
      this.clearAllGraceTimers();
      this.lastSeenPhaseVersion = 0;
      this.hasClockOffset = false;
      this.clockOffsetMs = 0;
    }

    const cleanCode = roomCodeInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    this.roomCode = cleanCode.length === 4 ? cleanCode : generateRoomCode();
    this.isSolo = false;

    const cleanName = name.trim().slice(0, 20) || 'Driver';
    this.localPlayer = {
      id: this.localId,
      name: cleanName,
      driverName: cleanName,
      color,
      livery: color,
      isCreator: preserveSession ? Boolean(this.localPlayer.isCreator) : isCreator,
      isHost: preserveSession ? this.localPlayer.isHost : isCreator,
      ready: preserveSession ? this.localPlayer.ready : false,
      isReady: preserveSession ? this.localPlayer.ready : false,
      readyPhaseVersion: preserveSession ? (this.localPlayer.readyPhaseVersion ?? 0) : 0,
      away: false,
      spawnIndex: this.localPlayer.spawnIndex,
      tuning: { ...this.localPlayer.tuning },
      setup: { ...this.localPlayer.tuning },
      joinedAt: preserveSession ? this.localPlayer.joinedAt : Date.now(),
    };

    if (!preserveSession) {
      this.authoritativeState = {
        phase: 'lobby',
        phaseVersion: isCreator ? 1 : 0,
        phaseStartedAt: Date.now(),
        countdownEndAt: 0,
        sessionFormat: 'quali_race',
        gridOrder: [],
        hostId: isCreator ? this.localId : '',
      };
      this.lastSeenPhaseVersion = isCreator ? 1 : 0;
    }

    this.knownPlayers.set(this.localId, { ...this.localPlayer });
    this.setSyncState(preserveSession ? 'reconnecting' : 'syncing', preserveSession ? 'Reconnecting...' : 'Connecting...');

    const ch = supabase.channel(`pocket-gp-room-${this.roomCode}`, {
      config: {
        presence: { key: this.localId },
        broadcast: { self: false },
      },
    });

    ch.on('presence', { event: 'sync' }, () => {
      this.handlePresenceSync(ch);
    });

    ch.on('broadcast', { event: 'room_state_sync' }, ({ payload }) => {
      if (payload) {
        this.ingestAuthoritativeRoomState(payload as AuthoritativeRoomState);
      }
    });

    ch.on('broadcast', { event: 'room_state_request' }, () => {
      if (this.isHost && !this.isSolo) {
        this.broadcastRoomStateSnapshot();
      }
    });

    ch.on('broadcast', { event: 'telemetry' }, ({ payload }) => {
      if (payload) {
        const pkt = payload as TelemetryPacket;
        if (!this.explicitlyLeft.has(pkt.id)) {
          this.callbacks.onTelemetry(pkt);
        }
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
          await this.trackLocalPresence();
          this.setSyncState('synced', 'Synced');
          if (this.isHost) {
            this.startRoomStateHeartbeat();
            this.broadcastRoomStateSnapshot();
          } else {
            // Immediately request authoritative state upon joining or reconnecting
            this.requestRoomStateSync();
          }
          if (!settled) {
            settled = true;
            resolve(true);
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          this.setSyncState('reconnecting', 'Reconnecting...');
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }
      });
    });
  }

  /**
   * Automatically restores Supabase Realtime channel & Presence when returning from mobile background,
   * and requests an immediate authoritative room_state_sync so no player is ever left behind.
   */
  public async reconnectIfNeeded(): Promise<void> {
    if (this.isSolo || this.roomCode === 'SOLO' || !supabase || this.reconnecting) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setSyncState('reconnecting', 'Reconnecting...');
      return;
    }

    this.reconnecting = true;
    try {
      const state = (this.channel as (RealtimeChannel & { state?: string }) | null)?.state;
      if (this.channel && state === 'joined') {
        await this.trackLocalPresence();
        this.setSyncState('synced', 'Synced');
        if (this.isHost) {
          this.startRoomStateHeartbeat();
          this.broadcastRoomStateSnapshot();
        } else {
          this.requestRoomStateSync();
        }
      } else {
        this.setSyncState('reconnecting', 'Reconnecting...');
        await this.joinOrCreateRoom(
          this.roomCode,
          this.localPlayer.name,
          this.localPlayer.color,
          Boolean(this.localPlayer.isCreator),
          true
        );
      }
    } catch {
      this.setSyncState('reconnecting', 'Reconnecting...');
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
      this.callbacks.onPlayerRemoved?.(remoteId);
      this.emitSortedRoster();
      this.callbacks.onRoomToast({
        type: 'leave',
        playerName: removed.name,
        color: removed.color,
      });
    }
  }

  private normalizePresenceEntry(raw: Partial<PlayerMeta>): PlayerMeta | null {
    if (!raw || typeof raw.id !== 'string') return null;
    const name = (raw.driverName || raw.name || 'Driver').trim().slice(0, 20) || 'Driver';
    const color = raw.livery || raw.color || '#0e5fd8';
    const ready = Boolean(raw.isReady ?? raw.ready);
    const tuning = raw.setup || raw.tuning || { ...DEFAULT_TUNING };
    return {
      id: raw.id,
      name,
      driverName: name,
      color,
      livery: color,
      isCreator: Boolean(raw.isCreator),
      isHost: Boolean(raw.isHost),
      ready,
      isReady: ready,
      readyPhaseVersion: typeof raw.readyPhaseVersion === 'number' ? raw.readyPhaseVersion : 0,
      away: false,
      spawnIndex: typeof raw.spawnIndex === 'number' ? raw.spawnIndex : 0,
      tuning: { ...tuning },
      setup: { ...tuning },
      joinedAt: typeof raw.joinedAt === 'number' ? raw.joinedAt : Date.now(),
      roomState: raw.roomState,
    };
  }

  private handlePresenceSync(ch: RealtimeChannel): void {
    const state = ch.presenceState<Partial<PlayerMeta>>();
    const liveIds = new Set<string>();

    for (const key of Object.keys(state)) {
      const entries = state[key];
      if (!entries || entries.length === 0) continue;
      const latest = this.normalizePresenceEntry(entries[entries.length - 1]);
      if (!latest) continue;

      liveIds.add(latest.id);
      this.explicitlyLeft.delete(latest.id);

      const hadGraceTimer = this.graceTimers.has(latest.id);
      if (hadGraceTimer) {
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
        // If we are host and someone new just joined, immediately push authoritative state so they catch up!
        if (this.isHost) {
          this.broadcastRoomStateSnapshot();
        }
      }
    }

    // Ensure local player is always tracked in knownPlayers
    this.knownPlayers.set(this.localId, {
      ...this.localPlayer,
      away: false,
      roomState: this.isHost ? this.authoritativeState : undefined,
    });
    liveIds.add(this.localId);

    // Any previously known remote player missing from Presence enters 60s grace period (unless explicit Leave)
    for (const [id, meta] of this.knownPlayers.entries()) {
      if (id === this.localId || liveIds.has(id)) continue;
      if (this.explicitlyLeft.has(id)) {
        this.knownPlayers.delete(id);
        this.callbacks.onPlayerRemoved?.(id);
        continue;
      }
      if (!this.graceTimers.has(id)) {
        meta.away = true;
        const timerId = window.setTimeout(() => {
          this.graceTimers.delete(id);
          const expired = this.knownPlayers.get(id);
          if (expired && expired.away) {
            this.knownPlayers.delete(id);
            this.callbacks.onPlayerRemoved?.(id);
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

    // Reconcile authoritative room state from the elected active host's Presence metadata
    const electedHost = this.players.find((p) => p.isHost);
    if (electedHost && electedHost.id !== this.localId && electedHost.roomState) {
      this.ingestAuthoritativeRoomState(electedHost.roomState);
    }
  }

  /**
   * Deterministic Host Election:
   * - Prefer active (non-away) room creator (`isCreator === true`).
   * - Automatic failover: if creator leaves or goes away, elect the lowest active `playerId` in Presence.
   */
  private emitSortedRoster(): void {
    const prevWasHost = this.localPlayer.isHost;
    const list = Array.from(this.knownPlayers.values());

    // Stable display/spawn order: creator first, then joinedAt, then playerId
    list.sort((a, b) => {
      if (Boolean(a.isCreator) !== Boolean(b.isCreator)) return a.isCreator ? -1 : 1;
      if (a.joinedAt !== b.joinedAt) return a.joinedAt - b.joinedAt;
      return a.id.localeCompare(b.id);
    });

    const activeList = list.filter((p) => !p.away);
    let electedHostId = this.localId;

    if (activeList.length > 0) {
      const activeCreator = activeList.find((p) => p.isCreator);
      if (activeCreator) {
        electedHostId = activeCreator.id;
      } else {
        // Deterministic failover to lowest active playerId
        let lowest = activeList[0];
        for (let i = 1; i < activeList.length; i++) {
          if (activeList[i].id.localeCompare(lowest.id) < 0) {
            lowest = activeList[i];
          }
        }
        electedHostId = lowest.id;
      }
    } else if (list.length > 0) {
      let lowest = list[0];
      for (let i = 1; i < list.length; i++) {
        if (list[i].id.localeCompare(lowest.id) < 0) {
          lowest = list[i];
        }
      }
      electedHostId = lowest.id;
    }

    const rankMap = new Map<string, number>();
    this.lockedGridOrder.forEach((id, idx) => rankMap.set(id, idx));
    let extraSlot = this.lockedGridOrder.length;

    list.forEach((p, idx) => {
      p.isHost = p.id === electedHostId;
      if (rankMap.size > 0) {
        const assigned = rankMap.has(p.id) ? (rankMap.get(p.id) as number) : extraSlot++;
        p.spawnIndex = assigned % 12;
      } else {
        p.spawnIndex = idx % 12;
      }
      if (p.id === this.localId) {
        this.localPlayer.isHost = p.isHost;
        this.localPlayer.spawnIndex = p.spawnIndex;
      }
    });

    this.players = list.length > 0 ? list : [this.localPlayer];

    // Handle host failover transition seamlessly
    if (!this.isSolo) {
      if (!prevWasHost && this.localPlayer.isHost) {
        this.authoritativeState = {
          ...this.authoritativeState,
          hostId: this.localId,
          phaseVersion: Math.max(1, this.authoritativeState.phaseVersion),
          sentAt: Date.now(),
        };
        this.startRoomStateHeartbeat();
        void this.trackLocalPresence();
        this.broadcastRoomStateSnapshot();
        this.callbacks.onHostFailover?.(this.authoritativeState);
      } else if (prevWasHost && !this.localPlayer.isHost) {
        this.stopRoomStateHeartbeat();
      }
    }

    this.callbacks.onPlayersChange(this.players);
  }

  public async updateLocalMeta(
    patch: Partial<Pick<PlayerMeta, 'name' | 'color' | 'ready' | 'tuning'>>
  ): Promise<void> {
    const nextName = patch.name !== undefined ? patch.name : this.localPlayer.name;
    const nextColor = patch.color !== undefined ? patch.color : this.localPlayer.color;
    const nextReady = patch.ready !== undefined ? patch.ready : this.localPlayer.ready;
    const nextTuning = patch.tuning ? { ...patch.tuning } : this.localPlayer.tuning;
    const nextReadyPhaseVer =
      patch.ready !== undefined
        ? patch.ready
          ? this.authoritativeState.phaseVersion
          : 0
        : this.localPlayer.readyPhaseVersion ?? 0;

    this.localPlayer = {
      ...this.localPlayer,
      name: nextName,
      driverName: nextName,
      color: nextColor,
      livery: nextColor,
      ready: nextReady,
      isReady: nextReady,
      readyPhaseVersion: nextReadyPhaseVer,
      away: false,
      tuning: nextTuning,
      setup: { ...nextTuning },
    };

    this.knownPlayers.set(this.localId, {
      ...this.localPlayer,
      roomState: this.isHost ? this.authoritativeState : undefined,
    });
    this.players = this.players.map((p) => (p.id === this.localId ? { ...this.localPlayer } : p));
    this.callbacks.onPlayersChange(this.players);

    if (this.channel && !this.isSolo) {
      await this.trackLocalPresence();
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

  /**
   * 20 Hz (50ms) compact telemetry broadcast.
   * Skips redundant full-rate sends while stationary (e.g. Garage / standing still on grid).
   */
  public sendTelemetry(packet: TelemetryPacket, isGarage = false): void {
    if (!this.channel || this.isSolo || isGarage) return;
    const now = performance.now();
    const elapsed = now - this.lastTelemetrySent;
    if (elapsed < this.telemetryIntervalMs) return;

    const isStationary =
      Math.abs(packet.speed) < 0.05 &&
      Math.abs(packet.vx) < 0.05 &&
      Math.abs(packet.vz) < 0.05 &&
      Math.abs(packet.steer) < 0.02 &&
      packet.x === this.lastSentX &&
      packet.z === this.lastSentZ &&
      packet.yaw === this.lastSentYaw &&
      packet.lap === this.lastSentLap &&
      packet.sector === this.lastSentSector &&
      !packet.fin;

    if (isStationary && elapsed < this.stationaryIntervalMs) return;

    this.lastTelemetrySent = now;
    this.lastSentX = packet.x;
    this.lastSentZ = packet.z;
    this.lastSentYaw = packet.yaw;
    this.lastSentLap = packet.lap;
    this.lastSentSector = packet.sector;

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
   * Assigns every player's Starting Grid spawnIndex strictly in Qualifying classification order.
   */
  public applyGridOrder(gridOrder: string[]): void {
    if (!gridOrder || gridOrder.length === 0) return;
    this.lockedGridOrder = [...gridOrder];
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

  public clearGridOrder(): void {
    this.lockedGridOrder = [];
  }

  private async teardownChannelOnly(): Promise<void> {
    this.stopRoomStateHeartbeat();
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
    this.lastSeenPhaseVersion = 0;
  }
}
