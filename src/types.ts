export type GamePhase =
  | 'lobby'
  | 'garage'
  | 'qualifying'
  | 'quali_results'
  | 'countdown'
  | 'racing'
  | 'podium';

export type AuthoritativePhase =
  | 'lobby'
  | 'garage'
  | 'qualifying'
  | 'grid'
  | 'racing'
  | 'results';

export type SessionFormat = 'quick' | 'quali_race';

export type ConnectionSyncState = 'synced' | 'syncing' | 'reconnecting' | 'offline';

export interface AuthoritativeRoomState {
  phase: AuthoritativePhase;
  /** Sub-stage while phase === 'grid': 'quali_results' displays Starting Grid, 'countdown' runs 3-2-1-GO */
  gridStage?: 'quali_results' | 'countdown';
  phaseVersion: number;
  phaseStartedAt: number;
  countdownEndAt: number;
  sessionFormat: SessionFormat;
  gridOrder: string[];
  hostId: string;
  raceSessionId?: string;
  /** Sender wall-clock timestamp ms for cross-device clock skew compensation */
  sentAt?: number;
}

export type CameraMode = 'chase' | 'close' | 'fpp' | 'tcam';

export const CAMERA_MODE_LABELS: Record<CameraMode, string> = {
  chase: 'Chase Cam',
  close: 'Close Action Cam',
  fpp: 'FPP Helmet Cam',
  tcam: 'T-Cam TV Pod',
};

export interface TuningConfig {
  /** 0 = slammed (25mm), 100 = high clearance (70mm) */
  rideHeight: number;
  /** 0 = low drag (2 deg), 100 = max downforce (22 deg) */
  rearWing: number;
  /** 0 = tall gearing (top speed), 100 = short gearing (explosive accel) */
  finalDrive: number;
  /** 0 = low PSI (14 PSI, max grip), 100 = high PSI (26 PSI, low drag / easier drift) */
  tirePressure: number;
}

export interface DerivedPhysicsStats {
  /** Max speed in m/s */
  topSpeedMs: number;
  /** Peak acceleration in m/s^2 */
  accelMs2: number;
  /** Base mechanical cornering grip multiplier */
  mechanicalGrip: number;
  /** Speed-dependent aero downforce grip bonus */
  aeroDownforce: number;
  /** Rear-end driftability factor (higher = looser tail) */
  driftFactor: number;
  /** Aerodynamic drag coefficient */
  aeroDrag: number;
  /** Ride height bottom-out severity on Turn 3-4 sausage kerbs (0 = safe, 1 = severe) */
  bottomOutRisk: number;
  /** Visual chassis Y offset in meters from default 0.34 */
  chassisYOffset: number;
  /** Visual rear wing X rotation in radians */
  rearWingPitchRad: number;
  /** Display readouts for Garage UI */
  display: {
    rideHeightMm: number;
    wingAngleDeg: number;
    finalDriveRatio: string;
    tirePsi: string;
    estTopKmh: number;
    accelScore: number;
    gripScore: number;
    stabilityScore: number;
  };
}

export interface PlayerMeta {
  id: string;
  name: string;
  driverName?: string;
  color: string;
  livery?: string;
  isCreator?: boolean;
  isHost: boolean;
  ready: boolean;
  isReady?: boolean;
  /** Phase version for which this player marked Ready (prevents stale Ready across rematches) */
  readyPhaseVersion?: number;
  away?: boolean;
  spawnIndex: number;
  tuning: TuningConfig;
  setup?: TuningConfig;
  joinedAt: number;
  /** Authoritative room state stored inside the active host's Supabase Presence metadata */
  roomState?: AuthoritativeRoomState;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  senderName: string;
  color: string;
  text: string;
  timestamp: number;
}

export interface RoomToastEvent {
  type: 'join' | 'leave';
  playerName: string;
  color: string;
}

export interface TelemetryPacket {
  id: string;
  name: string;
  color: string;
  /** World position in Three.js space (rounded) */
  x: number;
  y: number;
  z: number;
  /** World horizontal velocity m/s (rounded) */
  vx: number;
  vz: number;
  /** Heading yaw radians (0 faces -Z) */
  yaw: number;
  /** Front wheel steer angle radians */
  steer: number;
  /** Forward speed m/s */
  speed: number;
  /** Current lap (1..3) */
  lap: number;
  /** Last passed sector/checkpoint index (0..6) */
  sector: number;
  /** Monotonic sender timestamp ms */
  t: number;
  /** Slip ratio 0..1 for remote tire dust */
  sl: number;
  /** Total race progress score for live ranking */
  prog: number;
  /** Finished flag */
  fin: boolean;
  /** Total finish time ms if finished */
  finMs: number;
  /** Best single lap ms */
  bestMs: number;
  /** Tuning visuals for remote karts */
  rh: number;
  rw: number;
}

export interface RaceResult {
  playerId: string;
  name: string;
  color: string;
  position: number;
  totalTimeMs: number;
  bestLapMs: number;
  finished: boolean;
  points: number;
  gotFastestLap: boolean;
  isLocal: boolean;
}

export interface LeaderboardRow {
  id?: string;
  player_name: string;
  kart_color: string;
  room_code: string;
  points: number;
  finish_position: number;
  total_time_ms: number;
  best_lap_ms: number;
  got_fastest_lap: boolean;
  created_at?: string;
}

export interface QualiStanding {
  playerId: string;
  name: string;
  color: string;
  position: number;
  bestLapMs: number; // 0 = no timed lap yet
  completedLaps: number;
  deltaToPoleMs: number;
  isLocal: boolean;
}

export interface TimingTowerEntry {
  playerId: string;
  name: string;
  color: string;
  position: number;
  /** 'LEADER', '+0.42s', '0:41.82', or '--:--' */
  gapText: string;
  isLocal: boolean;
}

export interface MinimapRacer {
  id: string;
  x: number;
  z: number;
  yaw: number;
  color: string;
  isLocal: boolean;
}

export interface ProximityAlert {
  left: 'none' | 'amber' | 'red';
  center: 'none' | 'amber' | 'red';
  right: 'none' | 'amber' | 'red';
}

export interface HudSnapshot {
  phase: GamePhase;
  speedKmh: number;
  /** Active gear label: '1'..'5' or 'R' */
  gearLabel: string;
  /** Normalized RPM (0..1) for tachometer bar */
  rpmRatio: number;
  /** Engine RPM in revolutions per minute (2500..12500) */
  rpmValue: number;
  lap: number;
  totalLaps: number;
  qualiSecondsLeft: number;
  position: number;
  totalRacers: number;
  raceTimeMs: number;
  currentLapMs: number;
  bestLapMs: number | null;
  checkpointIndex: number;
  totalCheckpoints: number;
  isDrifting: boolean;
  isBottomingOut: boolean;
  countdownValue: number | 'GO' | null;
  checkpointFlash: string | null;
  cameraMode: CameraMode;
  cameraToast: string | null;
  minimapRacers: MinimapRacer[];
  proximity: ProximityAlert;
  timingTower: TimingTowerEntry[];
}

export const KART_COLOR_PRESETS = [
  { name: 'GP Royal Blue', hex: '#0e5fd8' },
  { name: 'Scuderia Red', hex: '#dc2626' },
  { name: 'Papaya Orange', hex: '#ea580c' },
  { name: 'Racing Emerald', hex: '#059669' },
  { name: 'Championship Gold', hex: '#d97706' },
  { name: 'Alpine Cyan', hex: '#0284c7' },
  { name: 'Motorsport Violet', hex: '#7c3aed' },
  { name: 'Stealth Graphite', hex: '#334155' },
  { name: 'Pearl White', hex: '#f1f5f9' },
  { name: 'Magenta Apex', hex: '#db2777' },
] as const;

export const TOTAL_LAPS = 3;
export const QUALI_TARGET_LAPS = 2;
export const QUALI_DURATION_SEC = 90;
export const QUALI_RESULTS_DELAY_SEC = 6;
export const GARAGE_DURATION_SEC = 90;
