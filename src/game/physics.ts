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
  isDrifting: boolean;
  driftBoostActive: boolean;
  onKerbZone: boolean;
  isBottomingOut: boolean;
  chassisJoltY: number;
  wallImpactStrength: number;
}

const DOWN = new THREE.Vector3(0, -1, 0);
const UP = new THREE.Vector3(0, 1, 0);
const IDLE_RPM = 2500;
const REDLINE_RPM = 12500;

/**
 * Simple, rock-solid arcade kart physics:
 * - Direct forward velocity: tracks 100% dead-straight when holding W (zero unwanted sliding or spinning)
 * - Smooth, planted speed-sensitive steering
 * - Controlled Space-bar drift with subtle corner-exit boost on release
 * - Punchy +18-20% acceleration & top speed
 * - Smooth tangential wall glancing & accurate non-uniform scaled road/wall normals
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
  private bodyRoll = 0;
  private bodyPitch = 0;

  // Controlled Space-bar drift state
  private driftActive = false;
  private driftDir = 0;
  private driftChargeSec = 0;
  private driftBoostTimer = 0;

  // Purely visual/audio 5-speed gear indicator (never destabilizes driving physics)
  private displayGear = 1;

  // Scratch vectors (zero per-frame allocations)
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpQuatYaw = new THREE.Quaternion();
  private readonly tmpQuatTilt = new THREE.Quaternion();
  private readonly tmpQuatBody = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();

  public placeAtMarker(marker: TrackMarker): void {
    this.position.copy(marker.position);
    this.position.y += 0.05;
    this.velocity.set(0, 0, 0);
    this.yaw = marker.yaw;
    this.forwardSpeed = 0;
    this.steerAngleRad = 0;
    this.surfaceNormal.copy(marker.up);
    this.bodyRoll = 0;
    this.bodyPitch = 0;
    this.driftActive = false;
    this.driftDir = 0;
    this.driftChargeSec = 0;
    this.driftBoostTimer = 0;
    this.displayGear = 1;
    this.updateQuaternion();
  }

  public step(
    dt: number,
    input: DrivingInput,
    stats: DerivedPhysicsStats,
    roadCollider: THREE.Mesh,
    wallCollider: THREE.Mesh,
    kerbZones: THREE.Mesh | null,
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
    const absSpeed = Math.hypot(vFwd, vLat);
    const speedNorm = THREE.MathUtils.clamp(absSpeed / Math.max(30, stats.topSpeedMs), 0, 1);

    const throttle = controlsLocked ? 0 : input.throttle;
    const brake = controlsLocked ? 0 : input.brake;
    const steerInput = controlsLocked ? 0 : input.steer;
    const driftHeld = !controlsLocked && input.drift;

    // 1. Check kerb_zones (Turn 3-4 raised sausage kerbs)
    let onKerbZone = false;
    let isBottomingOut = false;
    let chassisJoltY = 0;
    if (kerbZones) {
      this.tmpOrigin.set(this.position.x, this.position.y + 1.8, this.position.z);
      this.raycaster.set(this.tmpOrigin, DOWN);
      this.raycaster.far = 3.2;
      const kerbHits = this.raycaster.intersectObject(kerbZones, false);
      if (kerbHits.length > 0) {
        onKerbZone = true;
        if (stats.bottomOutRisk > 0.05 && absSpeed > 5.0) {
          isBottomingOut = true;
          const scrub = 1.0 - (0.35 + stats.bottomOutRisk * 0.65) * safeDt * 1.35;
          vFwd *= Math.max(0.76, scrub);
          this.joltPhase += safeDt * 52.0;
          chassisJoltY = Math.abs(Math.sin(this.joltPhase)) * (0.032 + stats.bottomOutRisk * 0.045);
        } else if (absSpeed > 4.0) {
          this.joltPhase += safeDt * 34.0;
          chassisJoltY = Math.abs(Math.sin(this.joltPhase)) * 0.014;
        }
      }
    }

    // 2. Controlled Space-bar drift & corner-exit boost
    if (this.driftBoostTimer > 0) {
      this.driftBoostTimer = Math.max(0, this.driftBoostTimer - safeDt);
    }

    const canDriftSpeed = vFwd > 11.0;
    if (driftHeld && canDriftSpeed) {
      if (!this.driftActive && Math.abs(steerInput) > 0.18) {
        this.driftActive = true;
        this.driftDir = Math.sign(steerInput);
        this.driftChargeSec = 0;
        vLat -= this.driftDir * (1.8 + stats.driftFactor * 1.0);
      } else if (this.driftActive) {
        this.driftChargeSec += safeDt;
      }
    } else {
      if (this.driftActive && this.driftChargeSec >= 0.35 && throttle > 0.25 && vFwd > 9.0) {
        const chargeFactor = Math.min(1, (this.driftChargeSec - 0.25) / 0.85);
        this.driftBoostTimer = 0.45 + chargeFactor * 0.25;
        vFwd = Math.min(stats.topSpeedMs + 3.6, vFwd + 1.5 + chargeFactor * 2.0);
      }
      this.driftActive = false;
      this.driftDir = 0;
      this.driftChargeSec = 0;
    }

    // 3. Direct Punchy Acceleration, Responsive Braking, Aero Drag & Cornering Tire Scrub
    const boostActive = this.driftBoostTimer > 0;
    const absSteer = Math.abs(steerInput);
    // Smooth lock factor (0 on straights/small corrections <= 0.15, ramps smoothly to 1 at full steering lock)
    const steerLock = absSteer > 0.15 ? (absSteer - 0.15) / 0.85 : 0;
    const steerLockSq = steerLock * steerLock;

    if (throttle > 0.01) {
      const speedFrac = Math.max(0, vFwd / stats.topSpeedMs);
      const lowEndPunch = 1.0 + Math.exp(-speedFrac * 4.0) * 0.52;
      const topTaper = Math.max(0.06, 1.0 - Math.pow(speedFrac, 1.9));
      const boostBonus = boostActive ? 6.8 : 0;
      // Reduce forward drive progressively at heavy steering lock (gentle sweepers barely affected, hairpins scrub noticeably)
      const steerAccelMult = 1.0 - steerLockSq * 0.42;
      vFwd += throttle * (stats.accelMs2 * lowEndPunch * topTaper * steerAccelMult + boostBonus) * safeDt;
    }

    if (brake > 0.01) {
      if (vFwd > 1.0) {
        const brakeDecel = this.driftActive && throttle > 0.3 ? 6.5 : 31.0;
        vFwd = Math.max(0, vFwd - brake * brakeDecel * safeDt);
      } else if (!driftHeld) {
        vFwd = Math.max(-8.5, vFwd - brake * 12.5 * safeDt);
      }
    }

    // Longitudinal cornering drag (tire scrub): minimal on gentle sweepers, noticeable 25-40% drop in hard turns/drifts
    let cornerDragDecel = 0;
    if (steerLock > 0 && Math.abs(vFwd) > 4.0) {
      const driftScrubMult = this.driftActive ? 1.32 : 1.0;
      // Higher downforce / grip slightly reduces tire scrub penalty on cornering
      const gripRelief = Math.max(0.84, 1.08 - stats.aeroDownforce * 0.18);
      cornerDragDecel =
        (0.14 * steerLock + 0.38 * steerLockSq) *
        Math.abs(vFwd) *
        (0.45 + 0.55 * speedNorm) *
        driftScrubMult *
        gripRelief;
    }

    const dragDecel = 0.55 + stats.aeroDrag * vFwd * Math.abs(vFwd) + cornerDragDecel;
    if (Math.abs(vFwd) > 0.05) {
      vFwd -= Math.sign(vFwd) * dragDecel * safeDt;
    } else if (throttle < 0.01 && brake < 0.01) {
      vFwd = 0;
    }

    const effectiveMaxSpeed = stats.topSpeedMs + (boostActive ? 3.8 : 2.8);
    if (vFwd > effectiveMaxSpeed) {
      vFwd += (effectiveMaxSpeed - vFwd) * Math.min(1, safeDt * 4.5);
    }

    // 4. Smooth, Planted Speed-Sensitive Steering (dead-straight when steerInput === 0!)
    const speedSteerCurve = 2.65 - Math.pow(speedNorm, 0.85) * 1.25;
    const speedGate = Math.min(1, absSpeed / 3.4);
    const reverseSign = vFwd < -0.4 ? -1 : 1;

    this.steerAngleRad = steerInput * (0.44 - speedNorm * 0.17);

    const gripAuthority = 0.92 + (stats.mechanicalGrip - 1.0) * 0.22 + stats.aeroDownforce * speedNorm * 0.22;
    let yawRate: number;
    if (this.driftActive) {
      const intoDrift = steerInput * this.driftDir;
      const driftTurn = this.driftDir * (0.50 + intoDrift * 0.58);
      yawRate = driftTurn * (2.25 - speedNorm * 0.45) * gripAuthority;
    } else {
      // Strictly proportional to steerInput -> 0.000 yawRate when holding W straight!
      yawRate = steerInput * speedSteerCurve * speedGate * gripAuthority * reverseSign;
    }

    this.yaw += yawRate * safeDt;

    // Recompute heading basis after yaw update
    const sinY2 = Math.sin(this.yaw);
    const cosY2 = Math.cos(this.yaw);
    this.tmpFwd.set(-sinY2, 0, -cosY2);
    this.tmpRight.set(cosY2, 0, -sinY2);

    // 5. High-Stability Lateral Grip (planted in normal driving, controlled slide ONLY during Space drift!)
    const prevLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;
    const baseLateralGrip = stats.mechanicalGrip * 1.25 + stats.aeroDownforce * speedNorm * speedNorm * 1.35;
    const lateralStiffness = this.driftActive
      ? Math.max(2.1, (3.4 * baseLateralGrip) / Math.max(0.75, stats.driftFactor))
      : Math.max(8.0, 11.5 * baseLateralGrip);

    vLat = prevLat * Math.exp(-lateralStiffness * safeDt);
    if (!this.driftActive && Math.abs(vLat) < 0.04) {
      vLat = 0;
    }

    const maxLat = this.driftActive ? 11.5 : 4.5;
    vLat = THREE.MathUtils.clamp(vLat, -maxLat, maxLat);

    const slipRatio = Math.min(1, Math.abs(vLat) / Math.max(8.0, absSpeed));
    if (slipRatio > 0.16) {
      vFwd *= Math.max(0.93, 1.0 - slipRatio * (this.driftActive ? 0.16 : 0.22) * safeDt);
    }

    this.velocity.x = this.tmpFwd.x * vFwd + this.tmpRight.x * vLat;
    this.velocity.z = this.tmpFwd.z * vFwd + this.tmpRight.z * vLat;

    // 6. Integrate horizontal motion
    this.position.x += this.velocity.x * safeDt;
    this.position.z += this.velocity.z * safeDt;

    // 7. Smooth Tangential Wall Glancing against scaled wall_collider
    const wallImpactStrength = this.resolveWallGlancing(wallCollider, wallNormalMatrix, safeDt);

    vFwd = this.velocity.x * this.tmpFwd.x + this.velocity.z * this.tmpFwd.z;
    vLat = this.velocity.x * this.tmpRight.x + this.velocity.z * this.tmpRight.z;

    // 8. Ground Elevation & Exact Normal Raycast onto scaled road_collider
    this.tmpOrigin.set(this.position.x, this.position.y + 3.5, this.position.z);
    this.raycaster.set(this.tmpOrigin, DOWN);
    this.raycaster.far = 11.0;
    const roadHits = this.raycaster.intersectObject(roadCollider, false);
    if (roadHits.length > 0) {
      const hit = roadHits[0];
      const targetY = hit.point.y + 0.018;
      this.position.y += (targetY - this.position.y) * Math.min(1, safeDt * 26.0);

      if (hit.face) {
        this.tmpNormal.copy(hit.face.normal).applyMatrix3(roadNormalMatrix).normalize();
        if (this.tmpNormal.y < 0) this.tmpNormal.negate();
        this.surfaceNormal.lerp(this.tmpNormal, Math.min(1, safeDt * 11.0)).normalize();
      }
    }

    // Gentle slope gravity assist on Turn 6 Rollercoaster Crest
    const slopeAccel = -this.tmpFwd.dot(this.surfaceNormal) * 10.0;
    if (Math.abs(slopeAccel) > 0.08 && !controlsLocked) {
      vFwd += slopeAccel * safeDt;
      this.velocity.x = this.tmpFwd.x * vFwd + this.tmpRight.x * vLat;
      this.velocity.z = this.tmpFwd.z * vFwd + this.tmpRight.z * vLat;
    }

    // Subtle visual body roll & accel/brake pitch
    const targetRoll = THREE.MathUtils.clamp(-steerInput * speedNorm * 0.042, -0.055, 0.055);
    const targetPitch = THREE.MathUtils.clamp(
      ((throttle * 0.022 + (boostActive ? 0.012 : 0)) - brake * 0.030) * (1 - speedNorm * 0.45),
      -0.038,
      0.032
    );
    this.bodyRoll += (targetRoll - this.bodyRoll) * Math.min(1, safeDt * 11);
    this.bodyPitch += (targetPitch - this.bodyPitch) * Math.min(1, safeDt * 11);

    this.forwardSpeed = vFwd;
    this.updateQuaternion();

    // Purely visual/audio 5-speed gear & RPM mapping from speedNorm (smooth, deterministic, zero physics side-effects)
    const finalSpeedNorm = THREE.MathUtils.clamp(Math.abs(vFwd) / Math.max(30, stats.topSpeedMs), 0, 1.05);
    let shiftEvent: 'up' | 'down' | null = null;
    const isReverse = vFwd < -0.35;

    if (isReverse || finalSpeedNorm < 0.02) {
      this.displayGear = 1;
    } else {
      const upBounds = [0.23, 0.44, 0.65, 0.84];
      const downBounds = [0.18, 0.38, 0.58, 0.77];
      if (this.displayGear < 5 && finalSpeedNorm > upBounds[this.displayGear - 1]) {
        this.displayGear++;
        shiftEvent = 'up';
      } else if (this.displayGear > 1 && finalSpeedNorm < downBounds[this.displayGear - 2]) {
        this.displayGear--;
        shiftEvent = 'down';
      }
    }

    const gearLow = [0.0, 0.14, 0.34, 0.54, 0.73][this.displayGear - 1];
    const gearHigh = [0.25, 0.46, 0.67, 0.86, 1.04][this.displayGear - 1];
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
        ? THREE.MathUtils.clamp((Math.abs(vLat) - (this.driftActive ? 1.2 : 2.6)) / 5.8, 0, 1)
        : 0;

    return {
      position: this.position,
      quaternion: this.quaternion,
      forwardSpeedMs: this.forwardSpeed,
      lateralSpeedMs: vLat,
      speedKmh: Math.round(Math.abs(this.forwardSpeed) * 3.6),
      speedNorm: THREE.MathUtils.clamp(finalSpeedNorm, 0, 1),
      steerAngleRad: this.steerAngleRad,
      slipIntensity,
      signedSlipRad,
      gearLabel: isReverse ? 'R' : String(this.displayGear),
      rpmValue,
      rpmRatio,
      shiftEvent,
      isDrifting: this.driftActive || slipIntensity > 0.4,
      driftBoostActive: boostActive,
      onKerbZone,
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
    this.tmpQuatTilt.setFromUnitVectors(UP, this.surfaceNormal);
    this.tmpQuatYaw.setFromAxisAngle(UP, this.yaw);
    this.tmpEuler.set(this.bodyPitch, 0, this.bodyRoll, 'YXZ');
    this.tmpQuatBody.setFromEuler(this.tmpEuler);

    this.quaternion.copy(this.tmpQuatTilt).multiply(this.tmpQuatYaw).multiply(this.tmpQuatBody);
  }
}
