export type GamePhase = 'lobby' | 'garage' | 'countdown' | 'racing' | 'podium';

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
  color: string;
  isHost: boolean;
  ready: boolean;
  away?: boolean;
  spawnIndex: number;
  tuning: TuningConfig;
  joinedAt: number;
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
  /** Position [x, y, z] in Three.js world space */
  p: [number, number, number];
  /** Quaternion [x, y, z, w] */
  q: [number, number, number, number];
  /** Forward speed m/s */
  v: number;
  /** Front wheel steer angle radians */
  st: number;
  /** Slip ratio 0..1 for remote tire dust */
  sl: number;
  /** Current lap (1..3) */
  lap: number;
  /** Last passed checkpoint index (0..6) */
  cp: number;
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

export interface HudSnapshot {
  speedKmh: number;
  /** Active gear label: '1'..'5' or 'R' */
  gearLabel: string;
  /** Normalized RPM (0..1) for tachometer bar */
  rpmRatio: number;
  /** Engine RPM in revolutions per minute (2500..12500) */
  rpmValue: number;
  lap: number;
  totalLaps: number;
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
export const GARAGE_DURATION_SEC = 90;
