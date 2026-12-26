import * as THREE from 'three';
import type { DerivedPhysicsStats } from '../types';
import { CockpitDashDisplay, type DashTelemetryState } from './cockpitDash';

const FRONT_WHEEL_RADIUS = 0.165;
const REAR_WHEEL_RADIUS = 0.185;
const MAX_HEAD_YAW_RAD = THREE.MathUtils.degToRad(24);  // 24 deg look into apex
const MAX_HEAD_ROLL_RAD = THREE.MathUtils.degToRad(5.5); // 5.5 deg subtle helmet lean
const MAX_STEER_WHEEL_RAD = THREE.MathUtils.degToRad(35); // +-35 deg steering wheel rotation

let sharedContactShadowTex: THREE.CanvasTexture | null = null;
let sharedContactShadowGeo: THREE.PlaneGeometry | null = null;

/**
 * Generates ONE shared high-contrast procedural contact shadow texture (256x256):
 * - Soft dark elliptical underbody AO shadow (rgba(0,0,0,0.82) core fading smoothly to transparent)
 * - 4 tighter dark oval shadow patches positioned directly beneath each slick tire!
 */
function getSharedContactShadowResources(): {
  texture: THREE.CanvasTexture;
  geometry: THREE.PlaneGeometry;
} {
  if (sharedContactShadowTex && sharedContactShadowGeo) {
    return { texture: sharedContactShadowTex, geometry: sharedContactShadowGeo };
  }

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.clearRect(0, 0, size, size);

    // 1. Main chassis & undertray elliptical AO shadow (rgba(0,0,0,0.82) core -> transparent edge)
    ctx.save();
    ctx.translate(size * 0.5, size * 0.52);
    ctx.scale(0.76, 1.0);
    const bodyGrad = ctx.createRadialGradient(0, 0, size * 0.08, 0, 0, size * 0.44);
    bodyGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.82)');
    bodyGrad.addColorStop(0.45, 'rgba(0, 0, 0, 0.58)');
    bodyGrad.addColorStop(0.78, 'rgba(0, 0, 0, 0.22)');
    bodyGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = bodyGrad;
    ctx.beginPath();
    ctx.arc(0, 0, size * 0.44, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // 2. Four tighter dark oval contact patches directly beneath FL, FR, RL, RR tires
    // Plane footprint is 1.84m wide (X: -0.92..+0.92) x 2.66m long (Z: -1.33..+1.33)
    const toU = (wx: number) => ((wx + 0.92) / 1.84) * size;
    const toV = (wz: number) => ((wz + 1.33) / 2.66) * size;

    const tirePatches: [number, number, number, number][] = [
      [-0.58, -0.68, 22, 34], // wheel_FL
      [0.58, -0.68, 22, 34],  // wheel_FR
      [-0.61, 0.66, 28, 38],  // wheel_RL
      [0.61, 0.66, 28, 38],   // wheel_RR
    ];

    for (const [wx, wz, rx, ry] of tirePatches) {
      ctx.save();
      ctx.translate(toU(wx), toV(wz));
      ctx.scale(1, ry / rx);
      const tGrad = ctx.createRadialGradient(0, 0, rx * 0.12, 0, 0, rx);
      tGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.86)');
      tGrad.addColorStop(0.55, 'rgba(0, 0, 0, 0.52)');
      tGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
      ctx.fillStyle = tGrad;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  sharedContactShadowTex = new THREE.CanvasTexture(canvas);
  sharedContactShadowTex.colorSpace = THREE.SRGBColorSpace;
  sharedContactShadowGeo = new THREE.PlaneGeometry(1.84, 2.66);
  sharedContactShadowGeo.rotateX(-Math.PI / 2);

  return { texture: sharedContactShadowTex, geometry: sharedContactShadowGeo };
}

/**
 * Wraps a cloned kart.glb instance with animation handles for:
 * - chassis ride height (moves parented driver_body + driver_head automatically!)
 * - rear_wing pitch (X-axis)
 * - steering_wheel column rotation
 * - wheel_FL, wheel_FR (steer + spin) and wheel_RL, wheel_RR (spin)
 * - driver_head smooth apex look (yaw) + subtle corner lean (roll)
 * - dynamic paintable bodywork + matching helmet stripe material cloning
 */
export class KartRig {
  public readonly root: THREE.Group;
  public readonly bodyTiltGroup: THREE.Group;

  private chassis: THREE.Object3D | null = null;
  private rearWing: THREE.Object3D | null = null;
  private steeringWheel: THREE.Object3D | null = null;
  private driverHead: THREE.Object3D | null = null;
  private steerPivotFL: THREE.Group | null = null;
  private steerPivotFR: THREE.Group | null = null;
  private wheelFL: THREE.Object3D | null = null;
  private wheelFR: THREE.Object3D | null = null;
  private wheelRL: THREE.Object3D | null = null;
  private wheelRR: THREE.Object3D | null = null;

  private paintMaterials: THREE.MeshStandardMaterial[] = [];
  private contactShadowMat: THREE.MeshBasicMaterial | null = null;
  private cockpitDash: CockpitDashDisplay | null = null;
  private chassisBaseY = 0.34;
  private rearWingBaseY = 0.44;
  private steeringBaseX = -0.488692; // -28 deg in radians

  private wheelSpinFront = 0;
  private wheelSpinRear = 0;
  private steerWheelRoll = 0;
  private headYaw = 0;
  private headRoll = 0;
  private nameplate: THREE.Sprite | null = null;
  private currentName = '';
  private readonly tmpColor = new THREE.Color();

  constructor(template: THREE.Group, colorHex: string, isRemote = false) {
    this.root = new THREE.Group();
    this.bodyTiltGroup = new THREE.Group();
    this.root.add(this.bodyTiltGroup);

    const model = template.clone(true);

    // Clone both Bodywork_Paint AND Helmet_Accent per kart so kart body + helmet stripe match!
    model.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        mesh.castShadow = !isRemote;
        mesh.receiveShadow = true;

        const cloneMat = (m: THREE.Material): THREE.Material => {
          const mat = m as THREE.MeshStandardMaterial;
          if (
            mat.name === 'Bodywork_Paint' ||
            mat.name.startsWith('Bodywork_Paint') ||
            mat.name === 'Helmet_Accent' ||
            mat.name.startsWith('Helmet_Accent')
          ) {
            const c = mat.clone();
            this.paintMaterials.push(c);
            return c;
          }
          return mat;
        };

        if (Array.isArray(mesh.material)) {
          mesh.material = mesh.material.map(cloneMat);
        } else if (mesh.material) {
          mesh.material = cloneMat(mesh.material);
        }
      }
    });

    this.bodyTiltGroup.add(model);

    // Locate exact named animated nodes from kart.glb
    this.chassis = model.getObjectByName('chassis') ?? null;
    this.rearWing = model.getObjectByName('rear_wing') ?? null;
    this.steeringWheel = model.getObjectByName('steering_wheel') ?? null;
    this.driverHead = model.getObjectByName('driver_head') ?? null;
    this.wheelFL = model.getObjectByName('wheel_FL') ?? null;
    this.wheelFR = model.getObjectByName('wheel_FR') ?? null;
    this.wheelRL = model.getObjectByName('wheel_RL') ?? null;
    this.wheelRR = model.getObjectByName('wheel_RR') ?? null;

    if (this.chassis) {
      this.chassisBaseY = this.chassis.position.y;
    }
    if (this.rearWing) {
      this.rearWingBaseY = this.rearWing.position.y;
    }
    if (this.steeringWheel) {
      const euler = new THREE.Euler().setFromQuaternion(this.steeringWheel.quaternion, 'XYZ');
      this.steeringBaseX = euler.x;
      this.steeringWheel.rotation.order = 'XYZ';

      // Mount live self-lit 256x128 F1 telemetry screen ONLY on the local player's kart
      if (!isRemote) {
        this.cockpitDash = new CockpitDashDisplay();
        this.steeringWheel.add(this.cockpitDash.mesh);
      }
    }
    if (this.driverHead) {
      this.driverHead.rotation.order = 'YXZ';
    }

    // Wrap front wheels in Y-axis steering pivots at their exact hub positions
    this.steerPivotFL = this.wrapWheelInSteerPivot(this.wheelFL);
    this.steerPivotFR = this.wrapWheelInSteerPivot(this.wheelFR);

    // High-contrast grounded procedural Contact Shadow (0.025m above road, zero Z-fighting, 60 FPS on iOS!)
    const { texture, geometry } = getSharedContactShadowResources();
    this.contactShadowMat = new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const shadowMesh = new THREE.Mesh(geometry, this.contactShadowMat);
    shadowMesh.name = 'kart_contact_shadow';
    shadowMesh.position.set(0, 0.025, 0);
    shadowMesh.renderOrder = 2;
    this.root.add(shadowMesh);

    this.setColor(colorHex);
  }

  private wrapWheelInSteerPivot(wheel: THREE.Object3D | null): THREE.Group | null {
    if (!wheel || !wheel.parent) return null;
    const parent = wheel.parent;
    const pivot = new THREE.Group();
    pivot.name = `${wheel.name}_steerPivot`;
    pivot.position.copy(wheel.position);
    parent.add(pivot);
    wheel.position.set(0, 0, 0);
    pivot.add(wheel);
    return pivot;
  }

  public updateDashDisplay(state: DashTelemetryState, nowMs: number): void {
    this.cockpitDash?.update(state, nowMs);
  }

  public setColor(hex: string): void {
    this.tmpColor.set(hex);
    for (const mat of this.paintMaterials) {
      mat.color.copy(this.tmpColor);
    }
  }

  /**
   * Toggle local driver helmet visibility (hidden ONLY in FPP Helmet Cam to avoid clipping).
   */
  public setDriverHeadVisible(visible: boolean): void {
    if (this.driverHead) {
      this.driverHead.visible = visible;
    }
  }

  /**
   * Convert a point in chassis local space (which moves with Ride Height & kerb jolts)
   * into world coordinates for exact FPP Helmet Cam & T-Cam mounting.
   */
  public getChassisLocalPointWorld(localPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    this.root.updateMatrixWorld(true);
    out.copy(localPoint);
    if (this.chassis) {
      this.chassis.localToWorld(out);
    } else {
      this.root.localToWorld(out);
    }
    return out;
  }

  /**
   * Apply Ride Height (chassis Y — automatically carries parented driver_body & driver_head!),
   * Rear Wing pitch (X-axis), and dynamic weight-transfer suspension pitch (nose dive/squat) + body roll!
   */
  public applyTuningVisuals(
    stats: DerivedPhysicsStats,
    joltY = 0,
    chassisPitchRad = 0,
    chassisRollRad = 0
  ): void {
    this.applyRawTuningVisuals(
      stats.chassisYOffset + joltY,
      stats.rearWingPitchRad,
      chassisPitchRad,
      chassisRollRad
    );
  }

  public applyRawTuningVisuals(
    chassisYOffset: number,
    rearWingPitchRad: number,
    chassisPitchRad = 0,
    chassisRollRad = 0
  ): void {
    if (this.chassis) {
      this.chassis.position.y = this.chassisBaseY + chassisYOffset;
      this.chassis.rotation.set(chassisPitchRad, 0, chassisRollRad, 'XYZ');
    }
    if (this.rearWing) {
      // Follow chassis ride height & pitch squat/dive subtly while keeping wing aero angle crisp
      const wingPitchY = -Math.sin(chassisPitchRad) * 0.88;
      this.rearWing.position.y = this.rearWingBaseY + chassisYOffset + wingPitchY;
      this.rearWing.rotation.set(rearWingPitchRad + chassisPitchRad, 0, chassisRollRad, 'XYZ');
    }
    if (this.steeringWheel) {
      const steerPitchY = Math.sin(chassisPitchRad) * 0.22;
      this.steeringWheel.position.y = 0.48 + chassisYOffset + steerPitchY;
    }
  }

  /**
   * Spin all 4 wheels, steer front wheels & steering wheel, and smoothly animate driver_head
   * yaw (up to ~24 deg into turn) + subtle ~5.5 deg roll lean into corners.
   */
  public updateKinematics(forwardSpeedMs: number, steerRad: number, dt: number): void {
    const safeDt = Math.min(Math.max(dt, 0.001), 0.05);
    // Forward is -Z, so rolling forward rotates wheels negatively around local +X
    this.wheelSpinFront -= (forwardSpeedMs * safeDt) / FRONT_WHEEL_RADIUS;
    this.wheelSpinRear -= (forwardSpeedMs * safeDt) / REAR_WHEEL_RADIUS;

    if (this.steerPivotFL) this.steerPivotFL.rotation.y = steerRad;
    if (this.steerPivotFR) this.steerPivotFR.rotation.y = steerRad;

    if (this.wheelFL) this.wheelFL.rotation.x = this.wheelSpinFront;
    if (this.wheelFR) this.wheelFR.rotation.x = this.wheelSpinFront;
    if (this.wheelRL) this.wheelRL.rotation.x = this.wheelSpinRear;
    if (this.wheelRR) this.wheelRR.rotation.x = this.wheelSpinRear;

    const turnNorm = THREE.MathUtils.clamp(steerRad / 0.36, -1, 1);

    if (this.steeringWheel) {
      const targetWheelRoll = turnNorm * MAX_STEER_WHEEL_RAD;
      this.steerWheelRoll += (targetWheelRoll - this.steerWheelRoll) * (1 - Math.exp(-16.0 * safeDt));
      this.steeringWheel.rotation.set(this.steeringBaseX, 0, this.steerWheelRoll, 'XYZ');
    }

    if (this.driverHead) {
      const targetYaw = turnNorm * MAX_HEAD_YAW_RAD;
      // Positive rotation.z tilts local +Y toward -X (leaning helmet inward on left turns!)
      const targetRoll = turnNorm * MAX_HEAD_ROLL_RAD;

      const smooth = 1 - Math.exp(-10.5 * safeDt);
      this.headYaw += (targetYaw - this.headYaw) * smooth;
      this.headRoll += (targetRoll - this.headRoll) * smooth;

      this.driverHead.rotation.set(0, this.headYaw, this.headRoll, 'YXZ');
    }
  }

  public setNameplate(name: string, accentHex: string): void {
    const clean = name.trim().slice(0, 18) || 'Driver';
    if (this.nameplate && this.currentName === clean) return;
    this.currentName = clean;

    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, 256, 64);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.90)';
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(12, 10, 232, 44, 22);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = accentHex;
    ctx.beginPath();
    ctx.arc(36, 32, 9, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#0f172a';
    ctx.font = '700 22px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(clean, 56, 33, 178);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;

    if (!this.nameplate) {
      const mat = new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        depthTest: true,
        depthWrite: false,
      });
      this.nameplate = new THREE.Sprite(mat);
      this.nameplate.position.set(0, 1.62, 0);
      this.nameplate.scale.set(2.3, 0.58, 1);
      this.root.add(this.nameplate);
    } else {
      const mat = this.nameplate.material as THREE.SpriteMaterial;
      mat.map?.dispose();
      mat.map = tex;
      mat.needsUpdate = true;
    }
  }

  public dispose(): void {
    for (const m of this.paintMaterials) m.dispose();
    this.paintMaterials.length = 0;
    if (this.contactShadowMat) {
      this.contactShadowMat.dispose();
      this.contactShadowMat = null;
    }
    if (this.cockpitDash) {
      this.cockpitDash.dispose();
      this.cockpitDash = null;
    }
    if (this.nameplate) {
      this.root.remove(this.nameplate);
      const mat = this.nameplate.material as THREE.SpriteMaterial;
      mat.map?.dispose();
      mat.dispose();
      this.nameplate = null;
    }
    this.root.clear();
  }
}
