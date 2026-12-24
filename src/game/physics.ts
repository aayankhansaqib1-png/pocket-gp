import * as THREE from 'three';
import type { DerivedPhysicsStats } from '../types';
import type { DrivingInput } from './input';
import type { TrackMarker } from './assets';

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
  /** Outward lateral body roll + subtle kerb jitter */
  chassisRollRad: number;
  /** Speed-scaled kerb rumble intensity (0..1) when driving over red-and-white kerbs > 10 km/h */
  kerbRumbleIntensity: number;
  isDrifting: boolean;
  driftBoostActive: boolean;
  onKerbZone: boolean;
  isOnKerb: boolean;
  isBottomingOut: boolean;
  chassisJoltY: number;
  wallImpactStrength: number;
}

const DOWN = new THREE.Vector3(0, -1, 0);
const UP = new THREE.Vector3(0, 1, 0);
const IDLE_RPM = 2500;
const REDLINE_RPM = 12500;

/**
 * Planted, authentic Formula SAE / open-wheel kart physics:
 * - Realistic launch & power curve: 0–60 km/h ~2.2s, 0–100 km/h ~4.5s, top speed ~118–135 km/h
 * - Rock-solid straight-line tracking + planted steering with trail-braking turn-in bite
 * - Stronger visible weight-transfer pitch (nose dive / squat) and body roll on chassis
 * - Full-circuit red-and-white kerb detection (both wheel tracks) for vibration, rumble & haptics
 * - Turn 3–4 sausage kerb bottom-out detection for low Ride Height setups
 * - Progressive cornering tire scrub + smooth tangential wall glancing
 */
export class KartPhysics {
  public readonly position = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();
  public readonly quaternion = new THREE.Quaternion();

  public yaw = 0; // yaw=0 faces -Z
  public forwardSpeed = 0;
  public steerAngleRad = 0;

  private surfaceNormal = new THREE.Vector3(0, 1, 0);
  private raycaster = new THREE.Raycaster();
  private joltPhase = 0;

  // Smoothed G-forces for authentic weight-transfer chassis pitch & roll
  private smoothAx = 0;
  private smoothAy = 0;
  private chassisPitchRad = 0;
  private chassisRollRad = 0;
  private lastGroundY = 0;
  private kerbRayFrame = 0;
  private cachedWheelOnKerb = false;
  private cachedOnKerbZone = false;

  // Controlled Space-bar drift state
  private driftActive = false;
  private driftDir = 0;
  private driftChargeSec = 0;
  private driftBoostTimer = 0;

  // Clean speed-mapped 5-speed gear indicator
  private displayGear = 1;

  // Scratch vectors
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpQuatYaw = new THREE.Quaternion();
  private readonly tmpQuatTilt = new THREE.Quaternion();

  public placeAtMarker(marker: TrackMarker): void {
    this.position.copy(marker.position);
    this.lastGroundY = this.position.y;
    this.velocity.set(0, 0, 0);
    this.yaw = marker.yaw;
    this.forwardSpeed = 0;
    this.steerAngleRad = 0;
    this.surfaceNormal.copy(marker.up);
    this.smoothAx = 0;
    this.smoothAy = 0;
    this.chassisPitchRad = 0;
    this.chassisRollRad = 0;
    this.kerbRayFrame = 0;
    this.cachedWheelOnKerb = false;
    this.cachedOnKerbZone = false;
    this.driftActive = false;
    this.driftDir = 0;
    this.driftChargeSec = 0;
    this.driftBoostTimer = 0;
    this.displayGear = 1;
    this.updateQuaternion();
  }

  public restoreTransform(pos: [number, number, number], yaw: number): void {
    this.position.set(pos[0], pos[1], pos[2]);
    this.lastGroundY = pos[1];
    this.velocity.set(0, 0, 0);
    this.yaw = yaw;
    this.forwardSpeed = 0;
    this.steerAngleRad = 0;
    this.driftActive = false;
    this.updateQuaternion();
  }

  public step(
    dt: number,
    input: DrivingInput,
    stats: DerivedPhysicsStats,
    roadCollider: THREE.Mesh,
    wallCollider: THREE.Mesh,
    kerbZones: THREE.Mesh | null,
    kerbMeshes: THREE.Mesh[],
    visualSurfaceMeshes: THREE.Mesh[],
    roadNormalMatrix: THREE.Matrix3,
    wallNormalMatrix: THREE.Matrix3,
    controlsLocked: boolean
  ): KartPhysicsOutput {
    const safeDt = Math.min(dt, 0.05);

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    this.tmpFwd.set(-sinY, 0, -cosY);
    this.tmpRight.set(cosY, 0, -sinY);

    let vFwd = this.velocity.x * this.tmpFwd.x + this.velocity.z * this.tmpFwd.z;
    let vLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;
    const prevVFwd = vFwd;
    const absSpeed = Math.hypot(vFwd, vLat);
    const speedKmhNow = absSpeed * 3.6;
    const speedNorm = THREE.MathUtils.clamp(absSpeed / Math.max(28, stats.topSpeedMs), 0, 1);

    const throttle = controlsLocked ? 0 : input.throttle;
    const brake = controlsLocked ? 0 : input.brake;
    const steerInput = controlsLocked ? 0 : input.steer;
    const driftHeld = !controlsLocked && input.drift;

    // 1. Front-left & front-right wheel downward raycasts against track_visual kerbMeshes
    //    + Turn 3-4 kerbZones + 1.5cm-12cm raised lip step check (every 2nd frame for 60 FPS mobile)
    let onKerbZone = this.cachedOnKerbZone;
    let wheelOnKerb = this.cachedWheelOnKerb;
    this.kerbRayFrame = (this.kerbRayFrame + 1) & 1;

    if (this.kerbRayFrame === 0) {
      onKerbZone = false;
      wheelOnKerb = false;

      if (kerbZones) {
        this.tmpOrigin.set(this.position.x, this.position.y + 1.8, this.position.z);
        this.raycaster.set(this.tmpOrigin, DOWN);
        this.raycaster.far = 3.2;
        if (this.raycaster.intersectObject(kerbZones, false).length > 0) {
          onKerbZone = true;
          wheelOnKerb = true;
        }
      }

      if (!wheelOnKerb && speedKmhNow > 8.0) {
        // Exact front-left (-0.58, -0.68) and front-right (+0.58, -0.68) wheel world positions
        // (along tmpFwd = -Z forward, front axle is +0.68m along tmpFwd)
        const frontWheels: [number, number][] = [
          [-0.58, 0.68],
          [0.58, 0.68],
        ];
        this.raycaster.far = 2.6;

        for (const [sideX, fwdZ] of frontWheels) {
          const wx = this.position.x + this.tmpRight.x * sideX + this.tmpFwd.x * fwdZ;
          const wz = this.position.z + this.tmpRight.z * sideX + this.tmpFwd.z * fwdZ;
          this.tmpOrigin.set(wx, this.position.y + 1.35, wz);
          this.raycaster.set(this.tmpOrigin, DOWN);

          if (kerbMeshes.length > 0 && this.raycaster.intersectObjects(kerbMeshes, false).length > 0) {
            wheelOnKerb = true;
            break;
          }

          // Fallback: detect any 1.5cm–12cm raised kerb lip step between track_visual.glb & road_collider
          if (visualSurfaceMeshes.length > 0) {
            const visHits = this.raycaster.intersectObjects(visualSurfaceMeshes, false);
            if (visHits.length > 0) {
              const colHits = this.raycaster.intersectObject(roadCollider, false);
              if (colHits.length > 0) {
                const lipStep = visHits[0].point.y - colHits[0].point.y;
                if (lipStep >= 0.015 && lipStep <= 0.12) {
                  wheelOnKerb = true;
                  break;
                }
              }
            }
          }
        }
      }

      this.cachedOnKerbZone = onKerbZone;
      this.cachedWheelOnKerb = wheelOnKerb;
    }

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

    const canDriftSpeed = vFwd > 10.0;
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

    // 3. Realistic Formula SAE Acceleration, Progressive Torque, Aero Drag & Cornering Tire Scrub
    // Calibrated for: 0-60 km/h in ~2.2s, 0-100 km/h in ~4.5s, top speed ~118-135 km/h
    const boostActive = this.driftBoostTimer > 0;
    const absSteer = Math.abs(steerInput);
    const steerLock = absSteer > 0.15 ? (absSteer - 0.15) / 0.85 : 0;
    const steerLockSq = steerLock * steerLock;

    if (throttle > 0.01) {
      const speedFrac = Math.max(0, vFwd / stats.topSpeedMs);
      // Smooth progressive torque curve: realistic launch off line, strong mid-range, smooth top taper
      const powerband = 0.86 + 0.18 * Math.sin(Math.min(1, speedFrac / 0.52) * (Math.PI * 0.5));
      const topTaper = Math.max(0.36, 1.0 - Math.pow(speedFrac, 1.85) * 0.56);
      const boostBonus = boostActive ? 3.2 : 0;
      const steerAccelMult = 1.0 - steerLockSq * 0.40;
      vFwd += throttle * (stats.accelMs2 * powerband * topTaper * steerAccelMult + boostBonus) * safeDt;
    }

    if (brake > 0.01) {
      if (vFwd > 0.8) {
        const brakeDecel = this.driftActive && throttle > 0.3 ? 6.0 : 24.5;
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

    // Realistic rolling + quadratic aerodynamic drag (balances cleanly right at stats.topSpeedMs!)
    const dragDecel = 0.42 + stats.aeroDrag * vFwd * Math.abs(vFwd) + cornerDragDecel;
    if (Math.abs(vFwd) > 0.05) {
      vFwd -= Math.sign(vFwd) * dragDecel * safeDt;
    } else if (throttle < 0.01 && brake < 0.01) {
      vFwd = 0;
    }

    const effectiveMaxSpeed = stats.topSpeedMs + (boostActive ? 1.8 : 0.8);
    if (vFwd > effectiveMaxSpeed) {
      vFwd += (effectiveMaxSpeed - vFwd) * Math.min(1, safeDt * 5.0);
    }

    // 4. Planted, Authentic Speed-Sensitive Steering with Subtle Trail-Braking Turn-In Bite
    const speedSteerCurve = 2.55 - Math.pow(speedNorm, 0.85) * 1.18;
    const speedGate = Math.min(1, absSpeed / 3.2);
    const reverseSign = vFwd < -0.4 ? -1 : 1;

    this.steerAngleRad = steerInput * (0.43 - speedNorm * 0.17);

    // Subtle trail-braking front bite: braking while turning shifts weight forward onto front tires
    const trailBrakeBite = brake > 0.15 && vFwd > 8.0 && !this.driftActive ? 1.0 + brake * 0.11 : 1.0;
    const gripAuthority =
      (0.92 + (stats.mechanicalGrip - 1.0) * 0.22 + stats.aeroDownforce * speedNorm * 0.22) *
      trailBrakeBite;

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

    // 5. Balanced Lateral Tire Grip (planted on straights & corners, controllable slide on Space drift)
    const prevLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;
    const baseLateralGrip = stats.mechanicalGrip * 1.25 + stats.aeroDownforce * speedNorm * speedNorm * 1.35;
    const lateralStiffness = this.driftActive
      ? Math.max(2.2, (3.5 * baseLateralGrip) / Math.max(0.75, stats.driftFactor))
      : Math.max(8.2, 11.8 * baseLateralGrip);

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

    // 6. Integrate horizontal motion
    this.position.x += this.velocity.x * safeDt;
    this.position.z += this.velocity.z * safeDt;

    // 7. Smooth Tangential Wall Glancing
    const wallImpactStrength = this.resolveWallGlancing(wallCollider, wallNormalMatrix, safeDt);

    vFwd = this.velocity.x * this.tmpFwd.x + this.velocity.z * this.tmpFwd.z;
    vLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;

    // 8. Ground Elevation & Exact Normal Raycast onto scaled road_collider
    this.tmpOrigin.set(this.position.x, this.position.y + 3.5, this.position.z);
    this.raycaster.set(this.tmpOrigin, DOWN);
    this.raycaster.far = 11.0;
    let bumpDeltaY = 0;
    const roadHits = this.raycaster.intersectObject(roadCollider, false);
    if (roadHits.length > 0) {
      const hit = roadHits[0];
      // Snap visual tire bottoms flush to asphalt (0.0m hover gap) so the kart looks planted on the road
      const targetY = hit.point.y;
      bumpDeltaY = Math.abs(targetY - this.lastGroundY);
      this.lastGroundY = targetY;
      this.position.y += (targetY - this.position.y) * Math.min(1, safeDt * 30.0);

      if (hit.face) {
        this.tmpNormal.copy(hit.face.normal).applyMatrix3(roadNormalMatrix).normalize();
        if (this.tmpNormal.y < 0) this.tmpNormal.negate();
        this.surfaceNormal.lerp(this.tmpNormal, Math.min(1, safeDt * 11.0)).normalize();
      }
    }

    // Gentle slope gravity assist on Turn 6 Rollercoaster Crest
    const slopeAccel = -this.tmpFwd.dot(this.surfaceNormal) * 9.5;
    if (Math.abs(slopeAccel) > 0.08 && !controlsLocked) {
      vFwd += slopeAccel * safeDt;
      this.velocity.x = this.tmpFwd.x * vFwd + this.tmpRight.x * vLat;
      this.velocity.z = this.tmpFwd.z * vFwd + this.tmpRight.z * vLat;
    }

    // 9. Unmistakable Kerb Vibration (> 10 km/h whenever either front wheel hits a red-and-white kerb)
    const finalSpeedKmh = Math.abs(vFwd) * 3.6;
    const isOnKerb = (wheelOnKerb || bumpDeltaY > 0.085) && finalSpeedKmh > 10.0;
    let kerbRumbleIntensity = 0;
    if (isOnKerb) {
      const kerbSpeedFactor = THREE.MathUtils.clamp((finalSpeedKmh - 10.0) / 90.0, 0.35, 1.0);
      kerbRumbleIntensity = isBottomingOut ? 1.0 : kerbSpeedFactor;
      const freq = isBottomingOut ? 68.0 : 42.0 + kerbSpeedFactor * 28.0;
      this.joltPhase += safeDt * freq;
      // Crisp, visible chassis suspension chatter over kerb ridges!
      const amp = isBottomingOut
        ? 0.036 + stats.bottomOutRisk * 0.044
        : 0.018 + kerbSpeedFactor * 0.022;
      chassisJoltY = Math.sin(this.joltPhase) * amp;
      kerbRollJitter = Math.sin(this.joltPhase * 0.85) * (isBottomingOut ? 0.042 : 0.026 * kerbSpeedFactor);
    }

    // 10. Stronger, Authentic Weight-Transfer Suspension Pitch (Nose Dive / Squat) & Outward Body Roll
    const actualAx = THREE.MathUtils.clamp((vFwd - prevVFwd) / Math.max(0.004, safeDt), -25, 14);
    const actualAy = THREE.MathUtils.clamp(vFwd * yawRate, -22, 22);
    const gSmooth = 1 - Math.exp(-10.0 * safeDt);
    this.smoothAx += (actualAx - this.smoothAx) * gSmooth;
    this.smoothAy += (actualAy - this.smoothAy) * gSmooth;

    // Positive X rotation pitches nose UP (squat under accel); negative pitches nose DOWN (braking dive!)
    const targetPitch = THREE.MathUtils.clamp(this.smoothAx * 0.0036, -0.068, 0.048);
    // Turning LEFT (actualAy > 0) rolls sprung chassis outward to the RIGHT (-Z rotation)
    const targetRoll = THREE.MathUtils.clamp(-this.smoothAy * 0.0042, -0.078, 0.078) + kerbRollJitter;
    const suspSmooth = 1 - Math.exp(-12.5 * safeDt);
    this.chassisPitchRad += (targetPitch - this.chassisPitchRad) * suspSmooth;
    this.chassisRollRad += (targetRoll - this.chassisRollRad) * suspSmooth;

    this.forwardSpeed = vFwd;
    this.updateQuaternion();

    // Clean visual/audio 5-speed sequential gear & RPM mapping
    const finalSpeedNorm = THREE.MathUtils.clamp(Math.abs(vFwd) / Math.max(28, stats.topSpeedMs), 0, 1.05);
    let shiftEvent: 'up' | 'down' | null = null;
    const isReverse = vFwd < -0.35;

    if (isReverse || finalSpeedNorm < 0.02) {
      this.displayGear = 1;
    } else {
      const upBounds = [0.24, 0.45, 0.66, 0.85];
      const downBounds = [0.19, 0.39, 0.59, 0.78];
      if (this.displayGear < 5 && finalSpeedNorm > upBounds[this.displayGear - 1]) {
        this.displayGear++;
        shiftEvent = 'up';
      } else if (this.displayGear > 1 && finalSpeedNorm < downBounds[this.displayGear - 2]) {
        this.displayGear--;
        shiftEvent = 'down';
      }
    }

    const gearLow = [0.0, 0.14, 0.35, 0.55, 0.74][this.displayGear - 1];
    const gearHigh = [0.26, 0.47, 0.68, 0.87, 1.04][this.displayGear - 1];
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

    return {
      position: this.position,
      quaternion: this.quaternion,
      forwardSpeedMs: this.forwardSpeed,
      lateralSpeedMs: vLat,
      speedKmh: Math.round(finalSpeedKmh),
      speedNorm: THREE.MathUtils.clamp(finalSpeedNorm, 0, 1),
      steerAngleRad: this.steerAngleRad,
      slipIntensity,
      signedSlipRad,
      gearLabel: isReverse ? 'R' : String(this.displayGear),
      rpmValue,
      rpmRatio,
      shiftEvent,
      chassisPitchRad: this.chassisPitchRad,
      chassisRollRad: this.chassisRollRad,
      kerbRumbleIntensity,
      isDrifting: this.driftActive || slipIntensity > 0.4,
      driftBoostActive: boostActive,
      onKerbZone,
      isOnKerb,
      isBottomingOut,
      chassisJoltY,
      wallImpactStrength,
    };
  }

  private resolveWallGlancing(wallCollider: THREE.Mesh, wallNormalMatrix: THREE.Matrix3, dt: number): number {
    const feelerRadius = 1.06;
    const angles = [0, 0.42, -0.42, Math.PI * 0.5, -Math.PI * 0.5, Math.PI - 0.48, -Math.PI + 0.48, Math.PI];
    let maxImpact = 0;

    this.tmpOrigin.set(this.position.x, this.position.y + 0.60, this.position.z);

    for (let i = 0; i < angles.length; i++) {
      const a = this.yaw + angles[i];
      this.tmpDir.set(-Math.sin(a), 0, -Math.cos(a)).normalize();
      this.raycaster.set(this.tmpOrigin, this.tmpDir);
      this.raycaster.far = feelerRadius;

      const hits = this.raycaster.intersectObject(wallCollider, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const pen = feelerRadius - hit.distance;
        if (pen > 0.001) {
          if (hit.face) {
            this.tmpNormal.copy(hit.face.normal).applyMatrix3(wallNormalMatrix);
            this.tmpNormal.y = 0;
            if (this.tmpNormal.lengthSq() < 1e-4) {
              this.tmpNormal.copy(this.tmpDir).negate();
            } else {
              this.tmpNormal.normalize();
            }
            if (this.tmpNormal.dot(this.tmpDir) > 0) {
              this.tmpNormal.negate();
            }
          } else {
            this.tmpNormal.copy(this.tmpDir).negate();
          }

          this.position.x += this.tmpNormal.x * (pen + 0.03);
          this.position.z += this.tmpNormal.z * (pen + 0.03);
          this.tmpOrigin.x = this.position.x;
          this.tmpOrigin.z = this.position.z;

          const vn = this.velocity.x * this.tmpNormal.x + this.velocity.z * this.tmpNormal.z;
          if (vn < 0) {
            const speedBefore = Math.hypot(this.velocity.x, this.velocity.z);
            const impactFrac = speedBefore > 0.5 ? Math.min(1, -vn / speedBefore) : 0;
            const impactStrength = Math.min(1, -vn / 18.0);
            if (impactStrength > maxImpact) maxImpact = impactStrength;

            this.velocity.x -= this.tmpNormal.x * (vn * 1.04);
            this.velocity.z -= this.tmpNormal.z * (vn * 1.04);

            const retain = 0.96 - impactFrac * 0.12;
            this.velocity.x *= retain;
            this.velocity.z *= retain;

            const fwdDotN = this.tmpFwd.x * this.tmpNormal.x + this.tmpFwd.z * this.tmpNormal.z;
            if (fwdDotN < -0.05) {
              const crossY = this.tmpFwd.z * this.tmpNormal.x - this.tmpFwd.x * this.tmpNormal.z;
              this.yaw += Math.sign(crossY) * Math.min(0.45, Math.abs(fwdDotN) * 2.4) * dt * 4.8;
            }
          }
        }
      }
    }

    return maxImpact;
  }

  private updateQuaternion(): void {
    // Align kart base to road banking/slope + heading; dynamic weight-transfer pitch/roll drives chassis directly
    this.tmpQuatTilt.setFromUnitVectors(UP, this.surfaceNormal);
    this.tmpQuatYaw.setFromAxisAngle(UP, this.yaw);
    this.quaternion.copy(this.tmpQuatTilt).multiply(this.tmpQuatYaw);
  }
}
