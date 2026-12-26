import * as THREE from 'three';
import type { DerivedPhysicsStats } from '../types';
import type { DrivingInput } from './input';
import type {
  ProceduralTrackData,
  TrackMarker,
  TrackQueryResult,
  TrackSurfaceType,
} from '../track/proceduralTrack';

export interface KartPhysicsOutput {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  forwardSpeedMs: number;
  lateralSpeedMs: number;
  speedKmh: number;
  speedNorm: number;
  steerAngleRad: number;
  slipIntensity: number;
  signedSlipRad: number;
  gearLabel: string;
  rpmValue: number;
  rpmRatio: number;
  shiftEvent: 'up' | 'down' | null;
  /** Stronger, authentic weight-transfer chassis suspension pitch (nose dive / squat) */
  chassisPitchRad: number;
  /** Outward lateral body roll + subtle kerb/off-track jitter */
  chassisRollRad: number;
  /** Speed-scaled kerb rumble intensity (0..1) when driving over red-and-white kerbs > 10 km/h */
  kerbRumbleIntensity: number;
  isDrifting: boolean;
  driftBoostActive: boolean;
  onKerbZone: boolean;
  isOnKerb: boolean;
  isOffTrack: boolean;
  surface: TrackSurfaceType;
  /** Continuous arc-length distance along circuit spline (0..totalLength) */
  trackS: number;
  isBottomingOut: boolean;
  chassisJoltY: number;
  wallImpactStrength: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const IDLE_RPM = 2500;
const REDLINE_RPM = 12500;
const WHEEL_OFFSETS: readonly (readonly [number, number])[] = [
  [-0.58, 0.68],
  [0.58, 0.68],
  [-0.61, -0.66],
  [0.61, -0.66],
];
const GEAR_UP_BOUNDS = [0.24, 0.45, 0.66, 0.85] as const;
const GEAR_DOWN_BOUNDS = [0.19, 0.39, 0.59, 0.78] as const;
const GEAR_LOW = [0.0, 0.14, 0.35, 0.55, 0.74] as const;
const GEAR_HIGH = [0.26, 0.47, 0.68, 0.87, 1.04] as const;

/**
 * Planted, authentic open-wheel kart physics on the procedural Grand Prix circuit:
 * - Silky-smooth mathematical Y=0 road elevation (zero polygon seams or hover)
 * - Exact O(1) spline lookup for individual wheel red-and-white kerb detection
 * - Realistic grass & gravel off-track speed drag + rough rumble
 * - Smooth analytical barrier wall glancing (never snags or gets stuck)
 * - Realistic launch & power curve: 0-60 km/h ~2.2s, 0-100 km/h ~4.5s, top speed ~118-135 km/h
 */
export class KartPhysics {
  public readonly position = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();
  public readonly quaternion = new THREE.Quaternion();

  public yaw = 0; // yaw=0 faces -Z
  public forwardSpeed = 0;
  public steerAngleRad = 0;

  private lastSplineIdx = 0;
  private joltPhase = 0;

  // Smoothed G-forces for authentic weight-transfer chassis pitch & roll
  private smoothAx = 0;
  private smoothAy = 0;
  private chassisPitchRad = 0;
  private chassisRollRad = 0;

  // Controlled Space-bar drift state
  private driftActive = false;
  private driftDir = 0;
  private driftChargeSec = 0;
  private driftBoostTimer = 0;

  // Clean speed-mapped 5-speed gear indicator
  private displayGear = 1;

  // Scratch vectors & reusable output structs (zero per-frame allocations!)
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpQuatYaw = new THREE.Quaternion();
  private readonly centerQuery: TrackQueryResult = {
    sampleIndex: 0,
    s: 0,
    t: 0,
    centerX: 0,
    centerY: 0,
    centerZ: 0,
    tx: 0,
    tz: -1,
    rx: 1,
    rz: 0,
    lateralOffset: 0,
    leftWallDist: 15,
    rightWallDist: 15,
    surface: 'asphalt',
  };
  private readonly postQuery: TrackQueryResult = {
    sampleIndex: 0,
    s: 0,
    t: 0,
    centerX: 0,
    centerY: 0,
    centerZ: 0,
    tx: 0,
    tz: -1,
    rx: 1,
    rz: 0,
    lateralOffset: 0,
    leftWallDist: 15,
    rightWallDist: 15,
    surface: 'asphalt',
  };
  private readonly stepOut: KartPhysicsOutput = {
    position: this.position,
    quaternion: this.quaternion,
    forwardSpeedMs: 0,
    lateralSpeedMs: 0,
    speedKmh: 0,
    speedNorm: 0,
    steerAngleRad: 0,
    slipIntensity: 0,
    signedSlipRad: 0,
    gearLabel: '1',
    rpmValue: IDLE_RPM,
    rpmRatio: 0.04,
    shiftEvent: null,
    chassisPitchRad: 0,
    chassisRollRad: 0,
    kerbRumbleIntensity: 0,
    isDrifting: false,
    driftBoostActive: false,
    onKerbZone: false,
    isOnKerb: false,
    isOffTrack: false,
    surface: 'asphalt',
    trackS: 0,
    isBottomingOut: false,
    chassisJoltY: 0,
    wallImpactStrength: 0,
  };

  public placeAtMarker(marker: TrackMarker): void {
    this.position.set(marker.position.x, 0.0, marker.position.z);
    this.velocity.set(0, 0, 0);
    this.yaw = marker.yaw;
    this.forwardSpeed = 0;
    this.steerAngleRad = 0;
    this.lastSplineIdx = -1;
    this.smoothAx = 0;
    this.smoothAy = 0;
    this.chassisPitchRad = 0;
    this.chassisRollRad = 0;
    this.driftActive = false;
    this.driftDir = 0;
    this.driftChargeSec = 0;
    this.driftBoostTimer = 0;
    this.displayGear = 1;
    this.updateQuaternion();
  }

  public restoreTransform(pos: [number, number, number], yaw: number): void {
    this.position.set(pos[0], 0.0, pos[2]);
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.forwardSpeed = 0;
    this.steerAngleRad = 0;
    this.lastSplineIdx = -1;
    this.driftActive = false;
    this.updateQuaternion();
  }

  public step(
    dt: number,
    input: DrivingInput,
    stats: DerivedPhysicsStats,
    track: ProceduralTrackData,
    controlsLocked: boolean
  ): KartPhysicsOutput {
    const safeDt = Math.min(Math.max(dt, 0.001), 0.05);

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    this.tmpFwd.set(-sinY, 0, -cosY);
    this.tmpRight.set(cosY, 0, -sinY);

    let vFwd = this.velocity.x * this.tmpFwd.x + this.velocity.z * this.tmpFwd.z;
    let vLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;
    const prevVFwd = vFwd;
    const absSpeed = Math.hypot(vFwd, vLat);
    const speedNorm = THREE.MathUtils.clamp(absSpeed / Math.max(28, stats.topSpeedMs), 0, 1);

    const throttle = controlsLocked ? 0 : input.throttle;
    const brake = controlsLocked ? 0 : input.brake;
    const steerInput = controlsLocked ? 0 : input.steer;
    const driftHeld = !controlsLocked && input.drift;

    // 1. Exact O(1) Spline Surface Check at Kart Center + All 4 Wheels (zero raycast jitter, zero GC!)
    const hint = this.lastSplineIdx >= 0 ? this.lastSplineIdx : undefined;
    const centerQ = track.queryPoint(this.position.x, this.position.z, hint, this.centerQuery);
    this.lastSplineIdx = centerQ.sampleIndex;

    let wheelOnKerb = centerQ.surface === 'kerb' || centerQ.surface === 'chicane_kerb';
    let onKerbZone = centerQ.surface === 'chicane_kerb';
    let offTrackWheels = 0;
    let gravelWheels = 0;

    // Check FL, FR, RL, RR wheel footprints directly against the mathematical spline!
    for (let i = 0; i < 4; i++) {
      const sideX = WHEEL_OFFSETS[i][0];
      const fwdZ = WHEEL_OFFSETS[i][1];
      const wx = this.position.x + this.tmpRight.x * sideX + this.tmpFwd.x * fwdZ;
      const wz = this.position.z + this.tmpRight.z * sideX + this.tmpFwd.z * fwdZ;
      const surf = track.querySurface(wx, wz, centerQ.sampleIndex);
      if (surf === 'kerb') {
        wheelOnKerb = true;
      } else if (surf === 'chicane_kerb') {
        wheelOnKerb = true;
        onKerbZone = true;
      } else if (surf === 'gravel') {
        offTrackWheels++;
        gravelWheels++;
      } else if (surf === 'grass') {
        offTrackWheels++;
      }
    }

    const isOnGravel = centerQ.surface === 'gravel' || gravelWheels >= 2;
    const isOnGrass = !isOnGravel && (centerQ.surface === 'grass' || offTrackWheels >= 2);
    const isOffTrack = isOnGravel || isOnGrass;

    let isBottomingOut = false;
    let chassisJoltY = 0;
    let kerbRollJitter = 0;

    if (onKerbZone && stats.bottomOutRisk > 0.05 && absSpeed > 4.5) {
      isBottomingOut = true;
      const scrub = 1.0 - (0.35 + stats.bottomOutRisk * 0.65) * safeDt * 1.3;
      vFwd *= Math.max(0.76, scrub);
    }

    // 2. Controlled Space-bar drift & corner-exit boost
    if (this.driftBoostTimer > 0) {
      this.driftBoostTimer = Math.max(0, this.driftBoostTimer - safeDt);
    }

    const canDriftSpeed = vFwd > 10.0 && !isOnGravel;
    if (driftHeld && canDriftSpeed) {
      if (!this.driftActive && Math.abs(steerInput) > 0.18) {
        this.driftActive = true;
        this.driftDir = Math.sign(steerInput);
        this.driftChargeSec = 0;
        vLat -= this.driftDir * (1.5 + stats.driftFactor * 0.85);
      } else if (this.driftActive) {
        this.driftChargeSec += safeDt;
      }
    } else {
      if (this.driftActive && this.driftChargeSec >= 0.35 && throttle > 0.25 && vFwd > 8.5) {
        const chargeFactor = Math.min(1, (this.driftChargeSec - 0.25) / 0.85);
        this.driftBoostTimer = 0.42 + chargeFactor * 0.22;
        vFwd = Math.min(stats.topSpeedMs + 2.2, vFwd + 0.9 + chargeFactor * 1.1);
      }
      this.driftActive = false;
      this.driftDir = 0;
      this.driftChargeSec = 0;
    }

    // 3. Realistic Acceleration, Progressive Torque, Aero Drag, Cornering Scrub & Off-Track Drag
    const boostActive = this.driftBoostTimer > 0;
    const absSteer = Math.abs(steerInput);
    const steerLock = absSteer > 0.15 ? (absSteer - 0.15) / 0.85 : 0;
    const steerLockSq = steerLock * steerLock;

    if (throttle > 0.01) {
      const speedFrac = Math.max(0, vFwd / stats.topSpeedMs);
      const powerband = 0.86 + 0.18 * Math.sin(Math.min(1, speedFrac / 0.52) * (Math.PI * 0.5));
      const topTaper = Math.max(0.36, 1.0 - Math.pow(speedFrac, 1.85) * 0.56);
      const boostBonus = boostActive ? 3.2 : 0;
      const steerAccelMult = 1.0 - steerLockSq * 0.40;
      const offTrackPowerMult = isOnGravel ? 0.56 : isOnGrass ? 0.78 : 1.0;
      vFwd +=
        throttle *
        (stats.accelMs2 * powerband * topTaper * steerAccelMult * offTrackPowerMult + boostBonus) *
        safeDt;
    }

    if (brake > 0.01) {
      if (vFwd > 0.8) {
        const brakeDecel = this.driftActive && throttle > 0.3 ? 6.0 : 25.5;
        vFwd = Math.max(0, vFwd - brake * brakeDecel * safeDt);
      } else if (!driftHeld) {
        vFwd = Math.max(-7.5, vFwd - brake * 10.5 * safeDt);
      }
    }

    // Longitudinal cornering drag (tire scrub)
    let cornerDragDecel = 0;
    if (steerLock > 0 && Math.abs(vFwd) > 4.0) {
      const driftScrubMult = this.driftActive ? 1.30 : 1.0;
      const gripRelief = Math.max(0.84, 1.08 - stats.aeroDownforce * 0.18);
      cornerDragDecel =
        (0.13 * steerLock + 0.35 * steerLockSq) *
        Math.abs(vFwd) *
        (0.45 + 0.55 * speedNorm) *
        driftScrubMult *
        gripRelief;
    }

    // Off-track grass & gravel speed drag (gravel traps slow wide cars decisively!)
    let offTrackDrag = 0;
    if (isOnGravel && Math.abs(vFwd) > 3.5) {
      offTrackDrag = 7.5 + Math.abs(vFwd) * 0.42;
    } else if (isOnGrass && Math.abs(vFwd) > 5.0) {
      offTrackDrag = 2.8 + Math.abs(vFwd) * 0.16;
    }

    const dragDecel = 0.42 + stats.aeroDrag * vFwd * Math.abs(vFwd) + cornerDragDecel + offTrackDrag;
    if (Math.abs(vFwd) > 0.05) {
      vFwd -= Math.sign(vFwd) * dragDecel * safeDt;
    } else if (throttle < 0.01 && brake < 0.01) {
      vFwd = 0;
    }

    const effectiveMaxSpeed = stats.topSpeedMs + (boostActive ? 1.8 : 0.8);
    if (vFwd > effectiveMaxSpeed) {
      vFwd += (effectiveMaxSpeed - vFwd) * Math.min(1, safeDt * 5.0);
    }

    // 4. Planted Speed-Sensitive Steering with Subtle Trail-Braking Turn-In Bite
    const speedSteerCurve = 2.55 - Math.pow(speedNorm, 0.85) * 1.18;
    const speedGate = Math.min(1, absSpeed / 3.2);
    const reverseSign = vFwd < -0.4 ? -1 : 1;

    this.steerAngleRad = steerInput * (0.43 - speedNorm * 0.17);

    const trailBrakeBite = brake > 0.15 && vFwd > 8.0 && !this.driftActive ? 1.0 + brake * 0.11 : 1.0;
    const surfaceGripMult = isOnGravel ? 0.72 : isOnGrass ? 0.84 : 1.0;
    const gripAuthority =
      (0.92 + (stats.mechanicalGrip - 1.0) * 0.22 + stats.aeroDownforce * speedNorm * 0.22) *
      trailBrakeBite *
      surfaceGripMult;

    let yawRate: number;
    if (this.driftActive) {
      const intoDrift = steerInput * this.driftDir;
      const driftTurn = this.driftDir * (0.50 + intoDrift * 0.56);
      yawRate = driftTurn * (2.15 - speedNorm * 0.42) * gripAuthority;
    } else {
      yawRate = steerInput * speedSteerCurve * speedGate * gripAuthority * reverseSign;
    }

    this.yaw += yawRate * safeDt;

    const sinY2 = Math.sin(this.yaw);
    const cosY2 = Math.cos(this.yaw);
    this.tmpFwd.set(-sinY2, 0, -cosY2);
    this.tmpRight.set(cosY2, 0, -sinY2);

    // 5. Balanced Lateral Tire Grip
    const prevLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;
    const baseLateralGrip =
      (stats.mechanicalGrip * 1.25 + stats.aeroDownforce * speedNorm * speedNorm * 1.35) * surfaceGripMult;
    const lateralStiffness = this.driftActive
      ? Math.max(2.2, (3.5 * baseLateralGrip) / Math.max(0.75, stats.driftFactor))
      : Math.max(7.2, 11.8 * baseLateralGrip);

    vLat = prevLat * Math.exp(-lateralStiffness * safeDt);
    if (!this.driftActive && Math.abs(vLat) < 0.04) {
      vLat = 0;
    }

    const maxLat = this.driftActive ? 10.5 : 4.2;
    vLat = THREE.MathUtils.clamp(vLat, -maxLat, maxLat);

    const slipRatio = Math.min(1, Math.abs(vLat) / Math.max(7.5, absSpeed));
    if (slipRatio > 0.16) {
      vFwd *= Math.max(0.93, 1.0 - slipRatio * (this.driftActive ? 0.16 : 0.20) * safeDt);
    }

    this.velocity.x = this.tmpFwd.x * vFwd + this.tmpRight.x * vLat;
    this.velocity.z = this.tmpFwd.z * vFwd + this.tmpRight.z * vLat;

    // 6. Integrate horizontal motion on silky-smooth Y = 0 plane
    this.position.x += this.velocity.x * safeDt;
    this.position.z += this.velocity.z * safeDt;
    this.position.y = 0.0;

    // 7. Smooth Analytical Barrier Wall Glancing (impossible to clip or get stuck!)
    const postQ = track.queryPoint(this.position.x, this.position.z, this.lastSplineIdx, this.postQuery);
    this.lastSplineIdx = postQ.sampleIndex;

    const kartRadius = 1.08;
    let wallImpactStrength = 0;

    if (postQ.lateralOffset > postQ.rightWallDist - kartRadius) {
      const pen = postQ.lateralOffset - (postQ.rightWallDist - kartRadius);
      // Inward normal points LEFT (-right)
      const nx = -postQ.rx;
      const nz = -postQ.rz;
      this.position.x += nx * (pen + 0.02);
      this.position.z += nz * (pen + 0.02);
      wallImpactStrength = this.applyWallSlide(nx, nz, safeDt);
    } else if (postQ.lateralOffset < -(postQ.leftWallDist - kartRadius)) {
      const pen = -(postQ.leftWallDist - kartRadius) - postQ.lateralOffset;
      // Inward normal points RIGHT (+right)
      const nx = postQ.rx;
      const nz = postQ.rz;
      this.position.x += nx * (pen + 0.02);
      this.position.z += nz * (pen + 0.02);
      wallImpactStrength = this.applyWallSlide(nx, nz, safeDt);
    }

    vFwd = this.velocity.x * this.tmpFwd.x + this.velocity.z * this.tmpFwd.z;
    vLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;

    // 8. Unmistakable Kerb Vibration & Rough Off-Track Rumble (> 10 km/h)
    const finalSpeedKmh = Math.abs(vFwd) * 3.6;
    const isOnKerb = wheelOnKerb && finalSpeedKmh > 10.0;
    const roughOffTrack = isOffTrack && finalSpeedKmh > 14.0;
    let kerbRumbleIntensity = 0;

    if (isOnKerb) {
      const kerbSpeedFactor = THREE.MathUtils.clamp((finalSpeedKmh - 10.0) / 90.0, 0.4, 1.0);
      kerbRumbleIntensity = isBottomingOut ? 1.0 : kerbSpeedFactor;
      const freq = isBottomingOut ? 68.0 : 44.0 + kerbSpeedFactor * 28.0;
      this.joltPhase += safeDt * freq;
      const amp = isBottomingOut
        ? 0.036 + stats.bottomOutRisk * 0.044
        : 0.019 + kerbSpeedFactor * 0.022;
      chassisJoltY = Math.sin(this.joltPhase) * amp;
      kerbRollJitter =
        Math.sin(this.joltPhase * 0.85) * (isBottomingOut ? 0.042 : 0.026 * kerbSpeedFactor);
    } else if (roughOffTrack) {
      const offFactor = THREE.MathUtils.clamp((finalSpeedKmh - 14.0) / 85.0, 0.25, 0.85);
      kerbRumbleIntensity = isOnGravel ? offFactor * 0.72 : offFactor * 0.42;
      this.joltPhase += safeDt * (isOnGravel ? 36.0 : 26.0);
      chassisJoltY = Math.sin(this.joltPhase) * (isOnGravel ? 0.024 : 0.013) * offFactor;
      kerbRollJitter = Math.cos(this.joltPhase * 0.73) * (isOnGravel ? 0.024 : 0.012) * offFactor;
    }

    // 9. Weight-Transfer Suspension Pitch (Nose Dive / Squat) & Outward Body Roll
    const actualAx = THREE.MathUtils.clamp((vFwd - prevVFwd) / Math.max(0.004, safeDt), -25, 14);
    const actualAy = THREE.MathUtils.clamp(vFwd * yawRate, -22, 22);
    const gSmooth = 1 - Math.exp(-10.0 * safeDt);
    this.smoothAx += (actualAx - this.smoothAx) * gSmooth;
    this.smoothAy += (actualAy - this.smoothAy) * gSmooth;

    const targetPitch = THREE.MathUtils.clamp(this.smoothAx * 0.0036, -0.068, 0.048);
    const targetRoll = THREE.MathUtils.clamp(-this.smoothAy * 0.0042, -0.078, 0.078) + kerbRollJitter;
    const suspSmooth = 1 - Math.exp(-12.5 * safeDt);
    this.chassisPitchRad += (targetPitch - this.chassisPitchRad) * suspSmooth;
    this.chassisRollRad += (targetRoll - this.chassisRollRad) * suspSmooth;

    this.forwardSpeed = vFwd;
    this.updateQuaternion();

    // 10. Visual/Audio 5-Speed Sequential Gear & RPM Mapping
    const finalSpeedNorm = THREE.MathUtils.clamp(Math.abs(vFwd) / Math.max(28, stats.topSpeedMs), 0, 1.05);
    let shiftEvent: 'up' | 'down' | null = null;
    const isReverse = vFwd < -0.35;

    if (isReverse || finalSpeedNorm < 0.02) {
      this.displayGear = 1;
    } else {
      if (this.displayGear < 5 && finalSpeedNorm > GEAR_UP_BOUNDS[this.displayGear - 1]) {
        this.displayGear++;
        shiftEvent = 'up';
      } else if (this.displayGear > 1 && finalSpeedNorm < GEAR_DOWN_BOUNDS[this.displayGear - 2]) {
        this.displayGear--;
        shiftEvent = 'down';
      }
    }

    const gearLow = GEAR_LOW[this.displayGear - 1];
    const gearHigh = GEAR_HIGH[this.displayGear - 1];
    const inGearFrac = THREE.MathUtils.clamp((finalSpeedNorm - gearLow) / (gearHigh - gearLow), 0, 1);
    const floorRpmFrac = this.displayGear === 1 ? 0.04 : 0.42;
    const rpmRatio = controlsLocked
      ? THREE.MathUtils.clamp(0.05 + input.throttle * 0.36, 0, 1)
      : isReverse
        ? THREE.MathUtils.clamp(0.10 + Math.abs(vFwd) / 14, 0, 0.65)
        : THREE.MathUtils.clamp(floorRpmFrac + inGearFrac * (1 - floorRpmFrac), 0.04, 1.0);
    const rpmValue = Math.round(IDLE_RPM + rpmRatio * (REDLINE_RPM - IDLE_RPM));

    const signedSlipRad = absSpeed > 4.0 ? Math.atan2(vLat, Math.max(4.5, Math.abs(vFwd))) : 0;
    const slipIntensity =
      absSpeed > 8.0
        ? THREE.MathUtils.clamp((Math.abs(vLat) - (this.driftActive ? 1.1 : 2.5)) / 5.5, 0, 1)
        : 0;

    const out = this.stepOut;
    out.forwardSpeedMs = this.forwardSpeed;
    out.lateralSpeedMs = vLat;
    out.speedKmh = Math.round(finalSpeedKmh);
    out.speedNorm = THREE.MathUtils.clamp(finalSpeedNorm, 0, 1);
    out.steerAngleRad = this.steerAngleRad;
    out.slipIntensity = slipIntensity;
    out.signedSlipRad = signedSlipRad;
    out.gearLabel = isReverse ? 'R' : String(this.displayGear);
    out.rpmValue = rpmValue;
    out.rpmRatio = rpmRatio;
    out.shiftEvent = shiftEvent;
    out.chassisPitchRad = this.chassisPitchRad;
    out.chassisRollRad = this.chassisRollRad;
    out.kerbRumbleIntensity = kerbRumbleIntensity;
    out.isDrifting = this.driftActive || slipIntensity > 0.4;
    out.driftBoostActive = boostActive;
    out.onKerbZone = onKerbZone;
    out.isOnKerb = isOnKerb;
    out.isOffTrack = isOffTrack;
    out.surface = isOnGravel
      ? 'gravel'
      : isOnGrass
        ? 'grass'
        : isOnKerb
          ? onKerbZone
            ? 'chicane_kerb'
            : 'kerb'
          : 'asphalt';
    out.trackS = postQ.s;
    out.isBottomingOut = isBottomingOut;
    out.chassisJoltY = chassisJoltY;
    out.wallImpactStrength = wallImpactStrength;
    return out;
  }

  /**
   * Gentle, damped multiplayer car-to-car contact resolver.
   * Clamps positional push and velocity impulse so 80ms latency touches never cause physics explosions.
   */
  public applySoftKartBump(
    nx: number,
    nz: number,
    overlap: number,
    remVx: number,
    remVz: number
  ): number {
    // Soft positional separation capped per frame so two overlapping karts ease apart smoothly
    const push = Math.min(0.24, overlap * 0.42);
    this.position.x += nx * push;
    this.position.z += nz * push;
    this.position.y = 0.0;

    // Damped relative velocity impulse only if closing toward the rival kart
    const relVn = (this.velocity.x - remVx) * nx + (this.velocity.z - remVz) * nz;
    if (relVn >= 0) return 0;

    const restitution = 0.16;
    const impulse = Math.min(4.2, -relVn * (0.5 + restitution * 0.5));
    this.velocity.x += nx * impulse;
    this.velocity.z += nz * impulse;

    // Mild tangential scrub so wheel-to-wheel rubbing feels grounded
    this.velocity.x *= 0.985;
    this.velocity.z *= 0.985;

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    this.forwardSpeed = this.velocity.x * -sinY + this.velocity.z * -cosY;
    return Math.min(0.65, -relVn / 14.0);
  }

  private applyWallSlide(nx: number, nz: number, dt: number): number {
    const vn = this.velocity.x * nx + this.velocity.z * nz;
    if (vn >= 0) return 0;

    const speedBefore = Math.hypot(this.velocity.x, this.velocity.z);
    const impactFrac = speedBefore > 0.5 ? Math.min(1, -vn / speedBefore) : 0;
    const impactStrength = Math.min(1, -vn / 18.0);

    // Project velocity cleanly onto the barrier tangent
    this.velocity.x -= nx * (vn * 1.04);
    this.velocity.z -= nz * (vn * 1.04);

    const retain = 0.96 - impactFrac * 0.14;
    this.velocity.x *= retain;
    this.velocity.z *= retain;

    // Gently straighten nose parallel to wall so karts glance cleanly instead of sticking
    const fwdDotN = this.tmpFwd.x * nx + this.tmpFwd.z * nz;
    if (fwdDotN < -0.05) {
      const crossY = this.tmpFwd.z * nx - this.tmpFwd.x * nz;
      this.yaw += Math.sign(crossY) * Math.min(0.45, Math.abs(fwdDotN) * 2.4) * dt * 4.8;
    }

    return impactStrength;
  }

  private updateQuaternion(): void {
    this.tmpQuatYaw.setFromAxisAngle(UP, this.yaw);
    this.quaternion.copy(this.tmpQuatYaw);
  }
}
