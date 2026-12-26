import * as THREE from 'three';
import {
  CAMERA_MODE_LABELS,
  QUALI_TARGET_LAPS,
  TOTAL_LAPS,
  type CameraMode,
  type GamePhase,
  type HudSnapshot,
  type MinimapRacer,
  type PlayerMeta,
  type ProximityAlert,
  type QualiStanding,
  type RaceResult,
  type TelemetryPacket,
  type TimingTowerEntry,
  type TuningConfig,
} from '../types';
import { type LoadedGameAssets, type TrackMarker } from './assets';
import type { TrackQueryResult } from '../track/proceduralTrack';
import { KartRig } from './kartRig';
import { KartPhysics } from './physics';
import { computeDerivedStats, DEFAULT_TUNING } from './tuning';
import { InputManager, isIOSDevice, isTouchDevice } from './input';
import { SoundEngine } from './audio';
import { ParticlePool } from './particles';
import type { FinishPayload, QualiLapPayload } from '../net/multiplayer';

interface RemoteSnapshot {
  receivedAt: number;
  senderT: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;
  steer: number;
  speed: number;
}

interface RemoteRacer {
  id: string;
  name: string;
  color: string;
  rig: KartRig;
  /** Pre-allocated rolling buffer of up to 6 snapshots ordered by local arrival time */
  snapshots: RemoteSnapshot[];
  snapshotCount: number;
  lastSenderT: number;
  renderYaw: number;
  prevRenderYaw: number;
  renderSpeed: number;
  prevRenderSpeed: number;
  renderSteer: number;
  renderVx: number;
  renderVz: number;
  chassisYOffset: number;
  rearWingPitchRad: number;
  chassisPitchRad: number;
  chassisRollRad: number;
  slip: number;
  lap: number;
  cp: number;
  prog: number;
  finished: boolean;
  finishMs: number;
  bestLapMs: number;
  qualiBestMs: number;
  qualiLaps: number;
  lastSeenAt: number;
  dustAccum: number;
}

export interface RaceEngineCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onLocalFinish: (result: { totalTimeMs: number; bestLapMs: number; topSpeedKmh: number; results: RaceResult[] }) => void;
  onLocalQualiLap?: (payload: QualiLapPayload) => void;
  onCountdownGo?: () => void;
  onSendTelemetry: (packet: TelemetryPacket, isGarage: boolean) => void;
  isRemoteAllowed?: (playerId: string) => boolean;
  getMirrorBezelRect?: () => DOMRect | null;
}

const POINTS_TABLE = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
const BASE_RACE_FOV = 60;
const MAX_RACE_FOV = 72;
const CAMERA_ORDER: CameraMode[] = ['chase', 'close', 'fpp', 'tcam'];
const WORLD_UP = new THREE.Vector3(0, 1, 0);

// 100ms Snapshot Interpolation + Damped Extrapolation constants
const SNAPSHOT_BUFFER_CAP = 6;
const INTERP_DELAY_MS = 100;
const MAX_EXTRAPOLATION_MS = 300;
const EXTRAP_DAMPING_K = 3.2;
const SNAP_DIVERGENCE_M = 8.0;
const SNAP_DIVERGENCE_SQ = SNAP_DIVERGENCE_M * SNAP_DIVERGENCE_M;

// Multiplayer collision & start ghosting constants
const START_GHOST_DURATION_SEC = 2.0;
const KART_CONTACT_RADIUS = 0.88;
const KART_MIN_CONTACT_DIST = KART_CONTACT_RADIUS * 2;
const KART_MIN_CONTACT_DIST_SQ = KART_MIN_CONTACT_DIST * KART_MIN_CONTACT_DIST;

function shortestAngleDelta(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

function createEmptySnapshots(): RemoteSnapshot[] {
  const arr: RemoteSnapshot[] = [];
  for (let i = 0; i < SNAPSHOT_BUFFER_CAP; i++) {
    arr.push({
      receivedAt: 0,
      senderT: 0,
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vz: 0,
      yaw: 0,
      steer: 0,
      speed: 0,
    });
  }
  return arr;
}

export class RaceEngine {
  private readonly container: HTMLElement;
  private readonly assets: LoadedGameAssets;
  private readonly callbacks: RaceEngineCallbacks;

  public readonly input = new InputManager();
  public readonly sound = new SoundEngine();

  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly isIOS: boolean;
  private readonly isMobile: boolean;
  private resizeDelayHandle: number | null = null;

  // Virtual F1 Rear-View Mirror (rendered to a lightweight 200x56 RT & blitted mirrored with zero readPixels!)
  private readonly mirrorCamera: THREE.PerspectiveCamera;
  private readonly mirrorTarget: THREE.WebGLRenderTarget;
  private readonly mirrorHudScene: THREE.Scene;
  private readonly mirrorHudCamera: THREE.OrthographicCamera;
  private readonly mirrorQuadGeo: THREE.PlaneGeometry;
  private readonly mirrorQuadMat: THREE.MeshBasicMaterial;
  private mirrorEnabled = true;
  private mirrorFrameCounter = 0;

  private readonly localRig: KartRig;
  private readonly physics = new KartPhysics();
  private readonly particles = new ParticlePool();

  private readonly remotes = new Map<string, RemoteRacer>();
  private readonly remoteFinishTimes = new Map<string, FinishPayload>();
  private readonly remoteQualiTimes = new Map<string, QualiLapPayload>();

  // Qualifying session state
  private qualiEndsAtMs = 0;
  private qualiCompletedLaps = 0;
  private qualiBestLapMs: number | null = null;
  private qualiLastSectorStartMs = 0;
  private qualiSectorTimesMs: number[] = [];

  private phase: GamePhase = 'lobby';
  private localId = 'local';
  private localName = 'Driver';
  private localColor = '#0e5fd8';
  private localTuning: TuningConfig = { ...DEFAULT_TUNING };
  private derivedStats = computeDerivedStats(DEFAULT_TUNING);

  // Garage / Lobby orbit state
  private orbitYaw = 0.65;
  private orbitPitch = 0.28;
  private orbitDist = 3.8;
  private isDraggingOrbit = false;
  private lastPointerX = 0;
  private lastPointerY = 0;

  // Race state
  private currentLap = 1;
  private nextCpIndex = 0; // 0..5 correspond to cp_1..cp_6; 6 means ready to cross start_finish
  private lastRespawnMarker: TrackMarker;
  private raceStartTimeMs = 0;
  private lapStartTimeMs = 0;
  private bestLapMs: number | null = null;
  private localFinished = false;
  private localFinishTotalMs = 0;
  private raceTopSpeedKmh = 0;
  private checkpointFlash: string | null = null;
  private checkpointFlashTimer = 0;
  private lastSpeedNorm = 0;

  // Countdown & start ghosting state
  private countdownTimer = 0;
  private lastCountdownStep = -1;
  private countdownValue: number | 'GO' | null = null;
  private goBannerTimer = 0;
  private raceGoElapsedSec = 0;

  // Dynamic chase / multi-camera state (Chase, Close Action, FPP Helmet, T-Cam)
  private cameraMode: CameraMode = 'chase';
  private cameraToast: string | null = null;
  private cameraToastTimer = 0;
  private fppLookYaw = 0;
  private fppHorizonRoll = 0;

  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camSwing = 0;
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpVec2 = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpDesiredLook = new THREE.Vector3();
  private readonly tmpLocalMount = new THREE.Vector3();
  private readonly tmpQuatCam = new THREE.Quaternion();
  private readonly tmpQuatLook = new THREE.Quaternion();
  private readonly tmpEulerCam = new THREE.Euler();
  private readonly tmpMirrorFwd = new THREE.Vector3();
  private readonly tmpMirrorLook = new THREE.Vector3();
  private readonly tmpProxFwd = new THREE.Vector3();
  private readonly tmpProxRight = new THREE.Vector3();
  private readonly tmpProxRel = new THREE.Vector3();
  private readonly tmpRemoteQuat = new THREE.Quaternion();
  private readonly tmpProgressQuery: TrackQueryResult = {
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
  private readonly tmpProximity: ProximityAlert = {
    left: 'none',
    center: 'none',
    right: 'none',
  };
  private readonly tmpTelemetryPacket: TelemetryPacket = {
    id: 'local',
    name: 'Driver',
    color: '#0e5fd8',
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vz: 0,
    yaw: 0,
    steer: 0,
    speed: 0,
    lap: 1,
    sector: 0,
    t: 0,
    sl: 0,
    prog: 0,
    fin: false,
    finMs: 0,
    bestMs: 0,
    rh: 50,
    rw: 50,
  };

  private animFrameId = 0;
  private lastFrameTime = performance.now();
  private lastHudEmit = 0;
  private emitDustAccum = 0;
  private lastKerbVibrateMs = 0;

  // Garage showcase pose on sunlit Main Straight in front of Pit Wall & Start/Finish Gantry (Y = 0.0 flush!)
  private readonly garageShowcasePos: THREE.Vector3;

  constructor(container: HTMLElement, assets: LoadedGameAssets, callbacks: RaceEngineCallbacks) {
    this.container = container;
    this.assets = assets;
    this.callbacks = callbacks;
    this.lastRespawnMarker = assets.startFinish;
    this.garageShowcasePos = assets.track.showcasePose.position.clone();

    this.isIOS = isIOSDevice();
    this.isMobile = this.isIOS || isTouchDevice();

    // 1. Mobile-optimized WebGLRenderer:
    //    - On iOS WebKit: cap pixelRatio <= 1.25, disable MSAA & shadow maps for locked 60 FPS without thermal throttle
    //    - On Desktop/Android: crisp antialias + soft shadow map with pixelRatio <= 1.5
    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isIOS,
      powerPreference: 'high-performance',
      alpha: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.isIOS ? 1.25 : 1.5));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = !this.isIOS;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);

    // 2. Scene with crisp bright daylight motorsport atmosphere (fog extended for 1.75x valley!)
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#cfe4fa');
    this.scene.fog = new THREE.Fog('#cfe4fa', 420, 1550);

    this.camera = new THREE.PerspectiveCamera(
      BASE_RACE_FOV,
      window.innerWidth / Math.max(1, window.innerHeight),
      0.08,
      2000
    );

    // Lightweight F1 Rear-View Mirror setup (200x56 RT + horizontally flipped UV HUD quad — zero readPixels!)
    this.mirrorCamera = new THREE.PerspectiveCamera(58, 200 / 56, 0.25, 110);
    this.mirrorTarget = new THREE.WebGLRenderTarget(200, 56, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.mirrorHudScene = new THREE.Scene();
    this.mirrorHudCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.mirrorQuadGeo = new THREE.PlaneGeometry(2, 2);
    const uvAttr = this.mirrorQuadGeo.attributes.uv;
    for (let i = 0; i < uvAttr.count; i++) {
      uvAttr.setX(i, 1 - uvAttr.getX(i));
    }
    uvAttr.needsUpdate = true;
    this.mirrorQuadMat = new THREE.MeshBasicMaterial({
      map: this.mirrorTarget.texture,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.mirrorHudScene.add(new THREE.Mesh(this.mirrorQuadGeo, this.mirrorQuadMat));

    // 3. Crisp daylight lighting (HemisphereLight + one optimized DirectionalLight)
    const hemi = new THREE.HemisphereLight('#f0f7ff', '#6b8e58', 1.15);
    this.scene.add(hemi);

    this.sunLight = new THREE.DirectionalLight('#fff8eb', 2.0);
    this.sunLight.position.set(60, 95, 45);
    this.sunLight.castShadow = !this.isIOS;
    this.sunLight.shadow.mapSize.width = 1024;
    this.sunLight.shadow.mapSize.height = 1024;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 220;
    const d = 38;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // 4. Add Visual Track + Particles + Local Player Kart
    this.scene.add(assets.trackVisual);
    this.scene.add(this.particles.mesh);

    this.localRig = new KartRig(assets.kartTemplate, this.localColor, false);
    this.localRig.applyTuningVisuals(this.derivedStats);
    this.scene.add(this.localRig.root);

    this.placeKartInShowcase();
    this.bindEvents();
    // Run an initial delayed resize sync for iOS Home Screen PWA launch in landscape
    if (this.isIOS) {
      this.scheduleDelayedResize();
    }
    this.loop();
  }

  private bindEvents(): void {
    window.addEventListener('resize', this.onViewportResize);
    window.addEventListener('orientationchange', this.onViewportResize);
    window.visualViewport?.addEventListener('resize', this.onViewportResize);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
  }

  private onVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      // Prevent huge delta-time spike immediately after returning from background/app-switch
      this.lastFrameTime = performance.now();
    }
  };

  private applyRendererResize(): void {
    const w = window.innerWidth || this.container.clientWidth || 1;
    const h = Math.max(1, window.innerHeight || this.container.clientHeight || 1);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.isIOS ? 1.25 : 1.5));
    this.renderer.setSize(w, h);
  }

  private scheduleDelayedResize(): void {
    if (this.resizeDelayHandle !== null) {
      window.clearTimeout(this.resizeDelayHandle);
    }
    this.resizeDelayHandle = window.setTimeout(() => {
      this.resizeDelayHandle = null;
      this.applyRendererResize();
    }, 150);
  }

  private onViewportResize = (): void => {
    this.applyRendererResize();
    if (this.isIOS) {
      this.scheduleDelayedResize();
    }
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.sound.unlock();
    if (this.phase === 'garage' || this.phase === 'lobby' || this.phase === 'podium') {
      this.isDraggingOrbit = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.isDraggingOrbit) return;
    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
    this.orbitYaw -= dx * 0.0075;
    this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + dy * 0.005, 0.10, 0.78);
  };

  private onPointerUp = (): void => {
    this.isDraggingOrbit = false;
  };

  public setLocalIdentity(id: string, name: string, color: string): void {
    this.localId = id;
    this.localName = name;
    this.localColor = color;
    this.localRig.setColor(color);
  }

  public setTuning(tuning: TuningConfig): void {
    this.localTuning = { ...tuning };
    this.derivedStats = computeDerivedStats(this.localTuning);
    this.localRig.applyTuningVisuals(this.derivedStats);
  }

  public setPhase(next: GamePhase, spawnIndex = 0, timingParam = 0): void {
    this.phase = next;

    if (next === 'lobby' || next === 'garage') {
      this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
      this.localRig.setDriverHeadVisible(true);
      this.resetSessionState(next === 'lobby');
      this.placeKartInShowcase();
      this.orbitDist = next === 'garage' ? 3.55 : 3.75;
      this.orbitPitch = next === 'garage' ? 0.24 : 0.26;
    } else if (next === 'qualifying') {
      this.beginQualifyingSession(spawnIndex, timingParam);
    } else if (next === 'quali_results') {
      this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
      this.localRig.setDriverHeadVisible(true);
      this.orbitDist = 3.9;
      this.orbitPitch = 0.25;
    } else if (next === 'countdown') {
      const countdownSec = timingParam > 0 ? timingParam : 3.2;
      this.beginRaceCountdown(spawnIndex, countdownSec);
    } else if (next === 'racing') {
      this.enterRacingCatchUp(spawnIndex, timingParam);
    } else if (next === 'podium') {
      this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
      this.localRig.setDriverHeadVisible(true);
      this.orbitDist = 4.1;
      this.orbitPitch = 0.26;
    }

    const showRemotes =
      next === 'qualifying' || next === 'countdown' || next === 'racing' || next === 'podium';
    for (const rem of this.remotes.values()) {
      rem.rig.root.visible = showRemotes;
    }
  }

  /**
   * Cleanly resets lap, checkpoint, finish, qualifying, and remote snapshot history
   * so back-to-back multiplayer races / rematches never carry stale state or ghost trails.
   */
  public resetSessionState(clearRemotesData = false): void {
    this.currentLap = 1;
    this.nextCpIndex = 0;
    this.bestLapMs = null;
    this.localFinished = false;
    this.localFinishTotalMs = 0;
    this.raceTopSpeedKmh = 0;
    this.raceGoElapsedSec = 0;
    this.qualiCompletedLaps = 0;
    this.qualiBestLapMs = null;
    this.qualiSectorTimesMs = [];
    this.countdownTimer = 0;
    this.countdownValue = null;
    this.goBannerTimer = 0;
    this.checkpointFlash = null;
    this.checkpointFlashTimer = 0;
    this.remoteFinishTimes.clear();
    this.remoteQualiTimes.clear();

    for (const rem of this.remotes.values()) {
      rem.snapshotCount = 0;
      rem.lastSenderT = 0;
      rem.renderSpeed = 0;
      rem.prevRenderSpeed = 0;
      rem.renderSteer = 0;
      rem.renderVx = 0;
      rem.renderVz = 0;
      rem.chassisPitchRad = 0;
      rem.chassisRollRad = 0;
      rem.slip = 0;
      rem.lap = 1;
      rem.cp = 0;
      rem.prog = 0;
      rem.finished = false;
      rem.finishMs = 0;
      rem.bestLapMs = 0;
      rem.qualiBestMs = 0;
      rem.qualiLaps = 0;
    }

    if (clearRemotesData) {
      // Keep remote rigs only if still in active room via syncLobbyPlayers
      this.lastSpeedNorm = 0;
      this.camSwing = 0;
    }
  }

  public removeRemotePlayer(playerId: string): void {
    const rem = this.remotes.get(playerId);
    if (rem) {
      this.scene.remove(rem.rig.root);
      rem.rig.dispose();
      this.remotes.delete(playerId);
    }
    this.remoteFinishTimes.delete(playerId);
    this.remoteQualiTimes.delete(playerId);
  }

  public clearAllRemotes(): void {
    for (const rem of this.remotes.values()) {
      this.scene.remove(rem.rig.root);
      rem.rig.dispose();
    }
    this.remotes.clear();
    this.remoteFinishTimes.clear();
    this.remoteQualiTimes.clear();
  }

  public haveAllActiveRacersFinished(activeIds: string[]): boolean {
    if (!this.localFinished) return false;
    for (const id of activeIds) {
      if (id === this.localId) continue;
      const fin = this.remoteFinishTimes.has(id);
      const rem = this.remotes.get(id);
      if (!fin && !(rem && rem.finished)) {
        return false;
      }
    }
    return true;
  }

  public toggleMirror(): boolean {
    this.mirrorEnabled = !this.mirrorEnabled;
    return this.mirrorEnabled;
  }

  public isMirrorEnabled(): boolean {
    return this.mirrorEnabled;
  }

  public cycleCameraMode(): CameraMode {
    const idx = CAMERA_ORDER.indexOf(this.cameraMode);
    this.cameraMode = CAMERA_ORDER[(idx + 1) % CAMERA_ORDER.length];
    this.applyCameraModeVisibility();
    this.cameraToast = CAMERA_MODE_LABELS[this.cameraMode];
    this.cameraToastTimer = 1.65;
    return this.cameraMode;
  }

  private applyCameraModeVisibility(): void {
    const inRaceView = this.phase === 'qualifying' || this.phase === 'countdown' || this.phase === 'racing';
    // CRITICAL: Hide local driver_head ONLY while actively in FPP Helmet Cam so it never clips!
    this.localRig.setDriverHeadVisible(!(inRaceView && this.cameraMode === 'fpp'));
  }

  private placeKartInShowcase(): void {
    this.localRig.root.position.copy(this.garageShowcasePos);
    this.localRig.root.quaternion.identity();
    this.localRig.applyTuningVisuals(this.derivedStats);
    this.localRig.updateKinematics(0, 0.14, 0.016);
    this.camPos.set(3.2, 1.35, this.garageShowcasePos.z + 3.2);
    this.camLook.set(0, 0.55, this.garageShowcasePos.z);
  }

  private beginQualifyingSession(spawnIndex: number, qualiEndsAtMs: number): void {
    const spawns = this.assets.spawns;
    const slot = spawns[spawnIndex % Math.max(1, spawns.length)] ?? this.assets.startFinish;
    this.physics.placeAtMarker(slot);
    this.lastRespawnMarker = slot;
    this.lastSpeedNorm = 0;
    this.camSwing = 0;

    this.localRig.root.position.copy(this.physics.position);
    this.localRig.root.quaternion.copy(this.physics.quaternion);
    this.localRig.applyTuningVisuals(this.derivedStats);
    this.localRig.updateKinematics(0, 0, 0.1);

    this.currentLap = 1;
    this.nextCpIndex = 0;
    this.bestLapMs = null;
    this.localFinished = false;
    this.localFinishTotalMs = 0;
    this.raceGoElapsedSec = 0;
    this.qualiEndsAtMs = qualiEndsAtMs;
    this.qualiCompletedLaps = 0;
    this.qualiBestLapMs = null;
    this.qualiSectorTimesMs = [];
    this.remoteQualiTimes.clear();
    for (const rem of this.remotes.values()) {
      rem.qualiBestMs = 0;
      rem.qualiLaps = 0;
      rem.snapshotCount = 0;
    }

    const nowMs = performance.now();
    this.raceStartTimeMs = nowMs;
    this.lapStartTimeMs = nowMs;
    this.qualiLastSectorStartMs = nowMs;
    this.countdownTimer = 0;
    this.countdownValue = null;
    this.goBannerTimer = 0;
    this.checkpointFlash = 'QUALIFYING — SET FASTEST LAP!';
    this.checkpointFlashTimer = 2.2;

    this.applyCameraModeVisibility();
    this.tmpVec.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(this.tmpVec, -5.6);
    this.camPos.y += 2.45;
    this.camLook.copy(this.physics.position).addScaledVector(this.tmpVec, 5.5);
    this.camLook.y += 0.72;
    this.camera.fov = BASE_RACE_FOV;
    this.camera.updateProjectionMatrix();
  }

  private beginRaceCountdown(spawnIndex: number, countdownSec = 3.2): void {
    const spawns = this.assets.spawns;
    const slot = spawns[spawnIndex % Math.max(1, spawns.length)] ?? this.assets.startFinish;
    this.physics.placeAtMarker(slot);
    this.lastRespawnMarker = slot;
    this.lastSpeedNorm = 0;
    this.camSwing = 0;

    this.localRig.root.position.copy(this.physics.position);
    this.localRig.root.quaternion.copy(this.physics.quaternion);
    this.localRig.applyTuningVisuals(this.derivedStats);
    this.localRig.updateKinematics(0, 0, 0.05);

    this.currentLap = 1;
    this.nextCpIndex = 0;
    this.bestLapMs = null;
    this.localFinished = false;
    this.localFinishTotalMs = 0;
    this.raceTopSpeedKmh = 0;
    this.raceGoElapsedSec = 0;
    this.remoteFinishTimes.clear();
    for (const rem of this.remotes.values()) {
      rem.finished = false;
      rem.finishMs = 0;
      rem.bestLapMs = 0;
      rem.lap = 1;
      rem.cp = 0;
      rem.prog = 0;
      rem.snapshotCount = 0;
    }
    this.checkpointFlash = null;
    this.checkpointFlashTimer = 0;

    // Synced 3-2-1-GO sequence
    const clampedSec = THREE.MathUtils.clamp(countdownSec, 0.4, 3.5);
    this.countdownTimer = clampedSec;
    this.lastCountdownStep = Math.ceil(clampedSec) + 1;
    this.countdownValue = Math.max(1, Math.min(3, Math.ceil(clampedSec)));
    this.goBannerTimer = 0;

    // Snap chase camera cleanly behind kart on starting grid and sync helmet visibility
    this.applyCameraModeVisibility();
    this.tmpVec.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(this.tmpVec, -5.6);
    this.camPos.y += 2.45;
    this.camLook.copy(this.physics.position).addScaledVector(this.tmpVec, 5.5);
    this.camLook.y += 0.72;
    this.camera.fov = BASE_RACE_FOV;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Force Catch-Up entry straight into active Racing if a client was stuck in Garage / Lobby
   * while the host had already transitioned past countdown into racing.
   */
  private enterRacingCatchUp(spawnIndex: number, phaseStartedAtWallMs = 0): void {
    const spawns = this.assets.spawns;
    const slot = spawns[spawnIndex % Math.max(1, spawns.length)] ?? this.assets.startFinish;
    this.physics.placeAtMarker(slot);
    this.lastRespawnMarker = slot;
    this.lastSpeedNorm = 0;
    this.camSwing = 0;

    this.localRig.root.position.copy(this.physics.position);
    this.localRig.root.quaternion.copy(this.physics.quaternion);
    this.localRig.applyTuningVisuals(this.derivedStats);
    this.localRig.updateKinematics(0, 0, 0.05);

    this.currentLap = 1;
    this.nextCpIndex = 0;
    this.bestLapMs = null;
    this.localFinished = false;
    this.localFinishTotalMs = 0;
    this.raceTopSpeedKmh = 0;
    this.raceGoElapsedSec = 0; // Give caught-up player full 2.0s start ghosting!
    this.remoteFinishTimes.clear();

    const nowPerf = performance.now();
    const elapsedWallMs =
      phaseStartedAtWallMs > 0 ? Math.max(0, Math.min(300_000, Date.now() - phaseStartedAtWallMs)) : 0;
    this.raceStartTimeMs = nowPerf - elapsedWallMs;
    this.lapStartTimeMs = nowPerf;
    this.countdownTimer = 0;
    this.countdownValue = 'GO';
    this.goBannerTimer = 1.0;
    this.checkpointFlash = 'RACE LIVE — GO!';
    this.checkpointFlashTimer = 1.8;

    this.applyCameraModeVisibility();
    this.tmpVec.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(this.tmpVec, -5.6);
    this.camPos.y += 2.45;
    this.camLook.copy(this.physics.position).addScaledVector(this.tmpVec, 5.5);
    this.camLook.y += 0.72;
    this.camera.fov = BASE_RACE_FOV;
    this.camera.updateProjectionMatrix();
  }

  public syncLobbyPlayers(players: PlayerMeta[]): void {
    const activeIds = new Set(players.map((p) => p.id));
    for (const [id] of this.remotes) {
      if (!activeIds.has(id)) {
        this.removeRemotePlayer(id);
      }
    }

    const showRemotes =
      this.phase === 'qualifying' ||
      this.phase === 'countdown' ||
      this.phase === 'racing' ||
      this.phase === 'podium';

    for (const p of players) {
      if (p.id === this.localId) continue;
      let rem = this.remotes.get(p.id);
      const rh = THREE.MathUtils.clamp((p.tuning?.rideHeight ?? 50) / 100, 0, 1);
      const rw = THREE.MathUtils.clamp((p.tuning?.rearWing ?? 50) / 100, 0, 1);
      const chassisYOffset = -0.042 + rh * 0.094;
      const rearWingPitchRad = -0.10 + rw * 0.42;

      if (!rem) {
        const rig = new KartRig(this.assets.kartTemplate, p.color, true);
        rig.setNameplate(p.name, p.color);
        const slot =
          this.assets.spawns[p.spawnIndex % Math.max(1, this.assets.spawns.length)] ??
          this.assets.startFinish;
        rig.root.position.copy(slot.position);
        rig.root.quaternion.copy(slot.quaternion);
        rig.applyRawTuningVisuals(chassisYOffset, rearWingPitchRad, 0, 0);
        this.scene.add(rig.root);

        rem = {
          id: p.id,
          name: p.name,
          color: p.color,
          rig,
          snapshots: createEmptySnapshots(),
          snapshotCount: 0,
          lastSenderT: 0,
          renderYaw: slot.yaw,
          prevRenderYaw: slot.yaw,
          renderSpeed: 0,
          prevRenderSpeed: 0,
          renderSteer: 0,
          renderVx: 0,
          renderVz: 0,
          chassisYOffset,
          rearWingPitchRad,
          chassisPitchRad: 0,
          chassisRollRad: 0,
          slip: 0,
          lap: 1,
          cp: 0,
          prog: 0,
          finished: false,
          finishMs: 0,
          bestLapMs: 0,
          qualiBestMs: 0,
          qualiLaps: 0,
          lastSeenAt: performance.now(),
          dustAccum: 0,
        };
        this.remotes.set(p.id, rem);
      } else {
        rem.name = p.name;
        rem.color = p.color;
        rem.chassisYOffset = chassisYOffset;
        rem.rearWingPitchRad = rearWingPitchRad;
        rem.rig.setColor(p.color);
        rem.rig.setNameplate(p.name, p.color);
        // On grid/countdown before telemetry arrives, keep remote synced to assigned grid slot
        if (this.phase === 'countdown' && rem.snapshotCount === 0) {
          const slot =
            this.assets.spawns[p.spawnIndex % Math.max(1, this.assets.spawns.length)] ??
            this.assets.startFinish;
          rem.rig.root.position.copy(slot.position);
          rem.rig.root.quaternion.copy(slot.quaternion);
          rem.renderYaw = slot.yaw;
          rem.prevRenderYaw = slot.yaw;
        }
      }
      rem.rig.root.visible = showRemotes;
    }
  }

  public ingestRemoteTelemetry(pkt: TelemetryPacket): void {
    if (pkt.id === this.localId) return;
    if (this.callbacks.isRemoteAllowed && !this.callbacks.isRemoteAllowed(pkt.id)) return;

    const nowMs = performance.now();
    const rh = THREE.MathUtils.clamp((pkt.rh ?? 50) / 100, 0, 1);
    const rw = THREE.MathUtils.clamp((pkt.rw ?? 50) / 100, 0, 1);
    const chassisYOffset = -0.042 + rh * 0.094;
    const rearWingPitchRad = -0.10 + rw * 0.42;

    let rem = this.remotes.get(pkt.id);
    if (!rem) {
      const rig = new KartRig(this.assets.kartTemplate, pkt.color, true);
      rig.setNameplate(pkt.name, pkt.color);
      rig.root.position.set(pkt.x, Math.max(0, pkt.y), pkt.z);
      this.tmpRemoteQuat.setFromAxisAngle(WORLD_UP, pkt.yaw);
      rig.root.quaternion.copy(this.tmpRemoteQuat);
      rig.applyRawTuningVisuals(chassisYOffset, rearWingPitchRad, 0, 0);
      this.scene.add(rig.root);

      rem = {
        id: pkt.id,
        name: pkt.name,
        color: pkt.color,
        rig,
        snapshots: createEmptySnapshots(),
        snapshotCount: 0,
        lastSenderT: 0,
        renderYaw: pkt.yaw,
        prevRenderYaw: pkt.yaw,
        renderSpeed: pkt.speed,
        prevRenderSpeed: pkt.speed,
        renderSteer: pkt.steer,
        renderVx: pkt.vx,
        renderVz: pkt.vz,
        chassisYOffset,
        rearWingPitchRad,
        chassisPitchRad: 0,
        chassisRollRad: 0,
        slip: pkt.sl,
        lap: pkt.lap,
        cp: pkt.sector,
        prog: pkt.prog,
        finished: pkt.fin,
        finishMs: pkt.finMs,
        bestLapMs: pkt.bestMs,
        qualiBestMs: 0,
        qualiLaps: 0,
        lastSeenAt: nowMs,
        dustAccum: 0,
      };
      this.remotes.set(pkt.id, rem);
    } else {
      // Discard out-of-order stale telemetry packets (allow reset if sender restarted tab)
      if (
        rem.lastSenderT > 0 &&
        pkt.t < rem.lastSenderT &&
        rem.lastSenderT - pkt.t < 10_000
      ) {
        return;
      }
      rem.chassisYOffset = chassisYOffset;
      rem.rearWingPitchRad = rearWingPitchRad;
      rem.slip = pkt.sl;
      rem.lap = pkt.lap;
      rem.cp = pkt.sector;
      rem.prog = pkt.prog;
      rem.finished = pkt.fin;
      rem.finishMs = pkt.finMs;
      rem.bestLapMs = pkt.bestMs;
      rem.lastSeenAt = nowMs;
    }

    rem.lastSenderT = pkt.t;

    // If rival jumped > 8m since last snapshot (e.g. respawn or grid reset), reset buffer & snap cleanly
    if (rem.snapshotCount > 0) {
      const prev = rem.snapshots[rem.snapshotCount - 1];
      const dx = pkt.x - prev.x;
      const dz = pkt.z - prev.z;
      if (dx * dx + dz * dz > SNAP_DIVERGENCE_SQ) {
        rem.snapshotCount = 0;
        rem.rig.root.position.set(pkt.x, Math.max(0, pkt.y), pkt.z);
        rem.renderYaw = pkt.yaw;
        rem.prevRenderYaw = pkt.yaw;
        this.tmpRemoteQuat.setFromAxisAngle(WORLD_UP, pkt.yaw);
        rem.rig.root.quaternion.copy(this.tmpRemoteQuat);
      }
    }

    // Append into pre-allocated rolling 6-snapshot buffer (zero heap allocation!)
    if (rem.snapshotCount >= SNAPSHOT_BUFFER_CAP) {
      const recycled = rem.snapshots.shift()!;
      rem.snapshots.push(recycled);
      rem.snapshotCount = SNAPSHOT_BUFFER_CAP;
    } else {
      rem.snapshotCount++;
    }
    const slot = rem.snapshots[rem.snapshotCount - 1];
    slot.receivedAt = nowMs;
    slot.senderT = pkt.t;
    slot.x = pkt.x;
    slot.y = Math.max(0, pkt.y);
    slot.z = pkt.z;
    slot.vx = pkt.vx;
    slot.vz = pkt.vz;
    slot.yaw = pkt.yaw;
    slot.steer = pkt.steer;
    slot.speed = pkt.speed;

    rem.rig.root.visible =
      this.phase === 'qualifying' ||
      this.phase === 'countdown' ||
      this.phase === 'racing' ||
      this.phase === 'podium';
  }

  public recordRemoteFinish(payload: FinishPayload): void {
    this.remoteFinishTimes.set(payload.id, payload);
    const rem = this.remotes.get(payload.id);
    if (rem) {
      rem.finished = true;
      rem.finishMs = payload.totalTimeMs;
      rem.bestLapMs = payload.bestLapMs;
    }
  }

  public recordRemoteQualiLap(payload: QualiLapPayload): void {
    if (payload.id === this.localId) return;
    const prev = this.remoteQualiTimes.get(payload.id);
    const best =
      prev && prev.bestLapMs > 0 && payload.bestLapMs > 0
        ? Math.min(prev.bestLapMs, payload.bestLapMs)
        : payload.bestLapMs > 0
          ? payload.bestLapMs
          : prev?.bestLapMs ?? 0;
    const merged: QualiLapPayload = {
      ...payload,
      bestLapMs: best,
      completedLaps: Math.max(prev?.completedLaps ?? 0, payload.completedLaps),
    };
    this.remoteQualiTimes.set(payload.id, merged);
    const rem = this.remotes.get(payload.id);
    if (rem) {
      rem.qualiBestMs = merged.bestLapMs;
      rem.qualiLaps = merged.completedLaps;
    }
  }

  public haveAllDriversFinishedQuali(): boolean {
    if (this.qualiCompletedLaps < QUALI_TARGET_LAPS) return false;
    for (const rem of this.remotes.values()) {
      const q = this.remoteQualiTimes.get(rem.id);
      const laps = Math.max(rem.qualiLaps, q?.completedLaps ?? 0);
      if (laps < QUALI_TARGET_LAPS) return false;
    }
    return true;
  }

  public getQualiStandings(): QualiStanding[] {
    const list: QualiStanding[] = [
      {
        playerId: this.localId,
        name: this.localName,
        color: this.localColor,
        position: 1,
        bestLapMs: this.qualiBestLapMs ?? 0,
        completedLaps: this.qualiCompletedLaps,
        deltaToPoleMs: 0,
        isLocal: true,
      },
    ];

    for (const rem of this.remotes.values()) {
      const q = this.remoteQualiTimes.get(rem.id);
      const best = Math.max(0, q?.bestLapMs ?? rem.qualiBestMs);
      const laps = Math.max(rem.qualiLaps, q?.completedLaps ?? 0);
      list.push({
        playerId: rem.id,
        name: rem.name,
        color: rem.color,
        position: 1,
        bestLapMs: best,
        completedLaps: laps,
        deltaToPoleMs: 0,
        isLocal: false,
      });
    }

    list.sort((a, b) => {
      const aHas = a.bestLapMs > 0;
      const bHas = b.bestLapMs > 0;
      if (aHas && bHas) return a.bestLapMs - b.bestLapMs;
      if (aHas) return -1;
      if (bHas) return 1;
      if (b.completedLaps !== a.completedLaps) return b.completedLaps - a.completedLaps;
      return a.name.localeCompare(b.name);
    });

    const poleMs = list[0]?.bestLapMs ?? 0;
    list.forEach((s, idx) => {
      s.position = idx + 1;
      s.deltaToPoleMs = poleMs > 0 && s.bestLapMs > 0 ? Math.max(0, s.bestLapMs - poleMs) : 0;
    });
    return list;
  }

  public getLiveResults(): RaceResult[] {
    const entries: RaceResult[] = [];
    const localProg = this.computeProgressScore(this.currentLap, this.nextCpIndex, this.physics.position);

    entries.push({
      playerId: this.localId,
      name: this.localName,
      color: this.localColor,
      position: 1,
      totalTimeMs: this.localFinished
        ? this.localFinishTotalMs
        : Math.max(0, performance.now() - this.raceStartTimeMs),
      bestLapMs: this.bestLapMs ?? 0,
      finished: this.localFinished,
      points: 0,
      gotFastestLap: false,
      isLocal: true,
    });

    const progMap = new Map<string, number>();
    progMap.set(this.localId, localProg);

    for (const rem of this.remotes.values()) {
      const finData = this.remoteFinishTimes.get(rem.id);
      const finished = rem.finished || Boolean(finData);
      const totalMs = finData?.totalTimeMs ?? rem.finishMs;
      const bestMs = finData?.bestLapMs ?? rem.bestLapMs;
      progMap.set(rem.id, rem.prog);
      entries.push({
        playerId: rem.id,
        name: rem.name,
        color: rem.color,
        position: 1,
        totalTimeMs: totalMs,
        bestLapMs: bestMs,
        finished,
        points: 0,
        gotFastestLap: false,
        isLocal: false,
      });
    }

    entries.sort((a, b) => {
      if (a.finished && b.finished) return a.totalTimeMs - b.totalTimeMs;
      if (a.finished) return -1;
      if (b.finished) return 1;
      return (progMap.get(b.playerId) ?? 0) - (progMap.get(a.playerId) ?? 0);
    });

    let fastestLapId: string | null = null;
    let fastestLapVal = Infinity;
    for (const e of entries) {
      if (e.bestLapMs > 10000 && e.bestLapMs < fastestLapVal) {
        fastestLapVal = e.bestLapMs;
        fastestLapId = e.playerId;
      }
    }

    entries.forEach((e, idx) => {
      e.position = idx + 1;
      const basePts = POINTS_TABLE[idx] ?? 0;
      const gotFL = e.playerId === fastestLapId;
      e.gotFastestLap = gotFL;
      e.points = basePts + (gotFL ? 5 : 0);
    });

    return entries;
  }

  private computeProgressScore(lap: number, nextCpIdx: number, pos: THREE.Vector3): number {
    const cps = this.assets.checkpoints;
    const totalGates = cps.length + 1;
    const q = this.assets.track.queryPoint(pos.x, pos.z, undefined, this.tmpProgressQuery);
    // Use continuous spline progress bounded safely by checkpoint gates so anti-cut & gaps are rock-solid
    const gateMin = (nextCpIdx / totalGates) * this.assets.track.totalLength;
    const gateMax = ((nextCpIdx + 1) / totalGates) * this.assets.track.totalLength;
    const clampedS = THREE.MathUtils.clamp(q.s, Math.max(0, gateMin - 60), Math.min(this.assets.track.totalLength, gateMax + 40));
    return (lap - 1) * this.assets.track.totalLength + clampedS;
  }

  private checkOrderedCheckpoints(nowMs: number): void {
    if (this.phase === 'racing' && this.localFinished) return;
    const cps = this.assets.checkpoints;
    const pos = this.physics.position;

    // Generous 26m radius covers the full 14m GP track + kerbs + runoff so wide lines never miss a gate
    const cpRadius = 26.0;
    const sfRadius = 26.0;

    if (this.nextCpIndex < cps.length) {
      const target = cps[this.nextCpIndex];
      const dx = pos.x - target.position.x;
      const dz = pos.z - target.position.z;
      if (dx * dx + dz * dz < cpRadius * cpRadius) {
        this.lastRespawnMarker = target;
        if (this.phase === 'qualifying') {
          this.qualiSectorTimesMs[this.nextCpIndex] = Math.round(nowMs - this.qualiLastSectorStartMs);
          this.qualiLastSectorStartMs = nowMs;
        }
        this.nextCpIndex++;
        this.sound.playCheckpointChime(false);
        const f1Sector = this.nextCpIndex === 2 ? 'SECTOR 1' : this.nextCpIndex === 4 ? 'SECTOR 2' : null;
        this.checkpointFlash = f1Sector ?? `CHECKPOINT ${this.nextCpIndex}/${cps.length}`;
        this.checkpointFlashTimer = 1.15;
      }
    } else {
      const sf = this.assets.startFinish;
      const dx = pos.x - sf.position.x;
      const dz = pos.z - sf.position.z;
      const forwardDot = dx * sf.forward.x + dz * sf.forward.z;
      if (dx * dx + dz * dz < sfRadius * sfRadius && forwardDot >= -3.5) {
        const lapMs = nowMs - this.lapStartTimeMs;
        if (this.bestLapMs === null || lapMs < this.bestLapMs) {
          this.bestLapMs = lapMs;
        }
        this.lastRespawnMarker = sf;
        this.nextCpIndex = 0;

        if (this.phase === 'qualifying') {
          this.qualiCompletedLaps++;
          const isNewBest = this.qualiBestLapMs === null || lapMs < this.qualiBestLapMs;
          if (isNewBest) {
            this.qualiBestLapMs = lapMs;
          }
          this.qualiSectorTimesMs[cps.length] = Math.round(nowMs - this.qualiLastSectorStartMs);
          this.qualiLastSectorStartMs = nowMs;
          this.lapStartTimeMs = nowMs;
          this.currentLap = Math.min(QUALI_TARGET_LAPS, this.qualiCompletedLaps + 1);
          this.sound.playCheckpointChime(true);

          const sec = Math.floor(lapMs / 1000);
          const min = Math.floor(sec / 60);
          const remSec = sec % 60;
          const cs = Math.floor((lapMs % 1000) / 10);
          const fmt = `${min}:${String(remSec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
          this.checkpointFlash = isNewBest
            ? `NEW BEST ${fmt}!`
            : `TIMED LAP ${this.qualiCompletedLaps}/${QUALI_TARGET_LAPS} · ${fmt}`;
          this.checkpointFlashTimer = 2.0;

          this.callbacks.onLocalQualiLap?.({
            id: this.localId,
            name: this.localName,
            color: this.localColor,
            bestLapMs: Math.round(this.qualiBestLapMs ?? lapMs),
            completedLaps: this.qualiCompletedLaps,
            sectors: [...this.qualiSectorTimesMs],
          });
          this.qualiSectorTimesMs = [];
          return;
        }

        if (this.currentLap >= TOTAL_LAPS) {
          this.localFinished = true;
          this.localFinishTotalMs = nowMs - this.raceStartTimeMs;
          this.phase = 'podium';
          this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
          this.sound.playFinishFanfare();
          const results = this.getLiveResults();
          this.callbacks.onLocalFinish({
            totalTimeMs: this.localFinishTotalMs,
            bestLapMs: this.bestLapMs ?? this.localFinishTotalMs / TOTAL_LAPS,
            topSpeedKmh: Math.round(this.raceTopSpeedKmh),
            results,
          });
        } else {
          this.currentLap++;
          this.lapStartTimeMs = nowMs;
          this.sound.playCheckpointChime(true);
          this.checkpointFlash = this.currentLap === TOTAL_LAPS ? 'FINAL LAP!' : `LAP ${this.currentLap}/${TOTAL_LAPS}`;
          this.checkpointFlashTimer = 1.8;
        }
      }
    }
  }

  public getRaceSessionSnapshot(): { lap: number; nextCpIndex: number; pos: [number, number, number]; yaw: number } {
    return {
      lap: this.currentLap,
      nextCpIndex: this.nextCpIndex,
      pos: [
        Math.round(this.physics.position.x * 100) / 100,
        Math.round(this.physics.position.y * 100) / 100,
        Math.round(this.physics.position.z * 100) / 100,
      ],
      yaw: this.physics.yaw,
    };
  }

  public triggerInstantRespawn(): void {
    if (this.phase !== 'racing' && this.phase !== 'qualifying') return;
    this.physics.placeAtMarker(this.lastRespawnMarker);
    this.camSwing = 0;
    this.sound.playRespawnSfx();
    this.checkpointFlash = 'RESPAWNED';
    this.checkpointFlashTimer = 0.9;
  }

  private loop = (): void => {
    this.animFrameId = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
    this.lastFrameTime = now;

    if (this.checkpointFlashTimer > 0) {
      this.checkpointFlashTimer -= dt;
      if (this.checkpointFlashTimer <= 0) this.checkpointFlash = null;
    }
    if (this.cameraToastTimer > 0) {
      this.cameraToastTimer -= dt;
      if (this.cameraToastTimer <= 0) this.cameraToast = null;
    }

    if (
      this.phase === 'lobby' ||
      this.phase === 'garage' ||
      this.phase === 'quali_results' ||
      this.phase === 'podium'
    ) {
      this.updateShowcaseOrPodium(dt, now);
    } else if (this.phase === 'qualifying' || this.phase === 'countdown' || this.phase === 'racing') {
      this.updateRacing(dt, now);
    }

    this.updateRemoteKarts(dt, now);
    this.particles.update(dt);

    const focus = this.localRig.root.position;
    this.sunLight.target.position.copy(focus);
    this.sunLight.position.set(focus.x + 42, focus.y + 72, focus.z + 32);

    this.renderer.render(this.scene, this.camera);

    // Virtual Rear-View Mirror pass (zero readPixels, throttled to every 2nd frame on mobile/iOS)
    if (
      this.mirrorEnabled &&
      (this.phase === 'qualifying' || this.phase === 'countdown' || this.phase === 'racing')
    ) {
      this.renderVirtualMirror();
    }
  };

  private renderVirtualMirror(): void {
    const rect = this.callbacks.getMirrorBezelRect?.();
    if (!rect || rect.width < 16 || rect.height < 12) return;

    const shouldRedrawTarget = !this.isMobile || this.mirrorFrameCounter++ % 2 === 0;
    if (shouldRedrawTarget) {
      this.tmpMirrorFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
      this.mirrorCamera.position
        .copy(this.physics.position)
        .addScaledVector(this.tmpMirrorFwd, -0.35);
      this.mirrorCamera.position.y += 1.02;

      this.tmpMirrorLook
        .copy(this.mirrorCamera.position)
        .addScaledVector(this.tmpMirrorFwd, -26);
      this.tmpMirrorLook.y -= 0.35;
      this.mirrorCamera.aspect = rect.width / Math.max(1, rect.height);
      this.mirrorCamera.updateProjectionMatrix();
      this.mirrorCamera.lookAt(this.tmpMirrorLook);

      const prevVis = this.localRig.root.visible;
      this.localRig.root.visible = false;
      this.renderer.setRenderTarget(this.mirrorTarget);
      this.renderer.render(this.scene, this.mirrorCamera);
      this.renderer.setRenderTarget(null);
      this.localRig.root.visible = prevVis;
    }

    const vw = window.innerWidth || this.container.clientWidth || 1;
    const vh = Math.max(1, window.innerHeight || this.container.clientHeight || 1);
    const x = Math.max(0, Math.round(rect.left + 2));
    const y = Math.max(0, Math.round(vh - rect.bottom + 2));
    const w = Math.max(1, Math.min(vw - x, Math.round(rect.width - 4)));
    const h = Math.max(1, Math.min(vh - y, Math.round(rect.height - 4)));

    this.renderer.autoClear = false;
    this.renderer.setScissorTest(true);
    this.renderer.setViewport(x, y, w, h);
    this.renderer.setScissor(x, y, w, h);
    this.renderer.clearDepth();
    this.renderer.render(this.mirrorHudScene, this.mirrorHudCamera);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, vw, vh);
    this.renderer.autoClear = true;
  }

  private updateShowcaseOrPodium(dt: number, nowMs: number): void {
    // Keep cockpit digital telemetry display alive with subtle glowing idle readout in Lobby & 3D Setup Bay
    this.localRig.updateDashDisplay(
      {
        speedKmh: 0,
        gearLabel: 'N',
        rpmRatio: 0.09 + Math.sin(nowMs * 0.004) * 0.025,
        rpmValue: 2500 + Math.round(Math.sin(nowMs * 0.0055) * 90),
        isIdleMode: true,
      },
      nowMs
    );

    if (!this.isDraggingOrbit) {
      this.orbitYaw += dt * (this.phase === 'garage' ? 0.24 : 0.28);
    }
    const target = this.localRig.root.position;
    const vw = window.innerWidth || this.container.clientWidth || 1;
    const vh = Math.max(1, window.innerHeight || this.container.clientHeight || 1);
    const aspect = vw / vh;
    const isMobileLandscape = aspect > 1.5 && vw < 960;

    // Give mobile landscape extra breathing room so full kart sits cleanly unclipped in the open right 60%
    const effectiveDist =
      isMobileLandscape && this.phase === 'lobby'
        ? 4.45
        : isMobileLandscape && this.phase === 'garage'
          ? 4.15
          : this.orbitDist;

    const horiz = Math.cos(this.orbitPitch) * effectiveDist;
    const vert = Math.sin(this.orbitPitch) * effectiveDist + (isMobileLandscape ? 0.42 : 0.45);

    // Frame the 3D kart cleanly beside the docked panel:
    // - Lobby panel sits on LEFT -> shift look target left in screen space so kart sits proudly in open right 60%
    // - Garage panel sits on RIGHT -> shift look target right in screen space so kart sits cleanly in open left 55%
    const wideScreen = vw >= 600;
    const screenShift =
      !wideScreen || this.phase === 'podium' || this.phase === 'quali_results'
        ? 0
        : this.phase === 'lobby'
          ? isMobileLandscape
            ? -1.05
            : -0.78
          : isMobileLandscape
            ? 0.85
            : 0.62;

    const camRightX = Math.cos(this.orbitYaw);
    const camRightZ = -Math.sin(this.orbitYaw);

    this.tmpVec2.set(
      target.x + camRightX * screenShift,
      target.y + 0.48,
      target.z + camRightZ * screenShift
    );
    this.tmpVec.set(
      this.tmpVec2.x + Math.sin(this.orbitYaw) * horiz,
      target.y + vert,
      this.tmpVec2.z + Math.cos(this.orbitYaw) * horiz
    );

    this.camPos.lerp(this.tmpVec, 1 - Math.exp(-8 * dt));
    this.camLook.lerp(this.tmpVec2, 1 - Math.exp(-10 * dt));

    this.camera.up.set(0, 1, 0);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);

    const showcaseFov = isMobileLandscape ? 48 : 44;
    if (Math.abs(this.camera.fov - showcaseFov) > 0.1) {
      this.camera.fov += (showcaseFov - this.camera.fov) * (1 - Math.exp(-6 * dt));
      this.camera.updateProjectionMatrix();
    }
  }

  private updateRacing(dt: number, nowMs: number): void {
    // Pass normalized speed for speed-sensitive steering damping
    const controls = this.input.poll(dt, this.lastSpeedNorm);

    let controlsLocked = false;
    if (this.phase === 'countdown') {
      controlsLocked = true;
      this.countdownTimer -= dt;
      const step = Math.ceil(this.countdownTimer);
      if (step !== this.lastCountdownStep && step >= 1 && step <= 3) {
        this.lastCountdownStep = step;
        this.countdownValue = step;
        this.sound.playCountdownBeep(false);
      }
      if (this.countdownTimer <= 0) {
        this.phase = 'racing';
        this.countdownValue = 'GO';
        this.goBannerTimer = 1.05;
        this.raceGoElapsedSec = 0;
        this.raceStartTimeMs = nowMs;
        this.lapStartTimeMs = nowMs;
        this.sound.playCountdownBeep(true);
        this.callbacks.onCountdownGo?.();
      }
    } else if (this.goBannerTimer > 0) {
      this.goBannerTimer -= dt;
      if (this.goBannerTimer <= 0) {
        this.countdownValue = null;
      }
    }

    if (this.phase === 'racing') {
      this.raceGoElapsedSec += dt;
    }

    if (controls.respawnPressed && !controlsLocked) {
      this.triggerInstantRespawn();
    }
    if (controls.cameraPressed) {
      this.cycleCameraMode();
    }

    const out = this.physics.step(
      dt,
      controls,
      this.derivedStats,
      this.assets.track,
      controlsLocked
    );

    // Gentle, damped multiplayer car-to-car contact:
    // Ghosted (no-collision) during Qualifying, Countdown, and the first 2.0s off the starting grid!
    if (
      this.phase === 'racing' &&
      !this.localFinished &&
      this.raceGoElapsedSec >= START_GHOST_DURATION_SEC &&
      this.remotes.size > 0
    ) {
      this.resolveMultiplayerKartCollisions(nowMs);
    }

    this.lastSpeedNorm = out.speedNorm;
    if (this.phase === 'racing' && out.speedKmh > this.raceTopSpeedKmh) {
      this.raceTopSpeedKmh = out.speedKmh;
    }

    // Apply transform, authentic weight-transfer chassis pitch/roll, kerb vibration, wheels & driver_head!
    this.localRig.root.position.copy(out.position);
    this.localRig.root.quaternion.copy(out.quaternion);
    this.localRig.applyTuningVisuals(
      this.derivedStats,
      out.chassisJoltY,
      out.chassisPitchRad,
      out.chassisRollRad
    );
    this.localRig.updateKinematics(out.forwardSpeedMs, out.steerAngleRad, dt);

    // Update local 3D steering-wheel telemetry display (~20 Hz throttled inside CockpitDashDisplay)
    const dashGear = controlsLocked && controls.throttle < 0.05 ? 'N' : out.gearLabel;
    this.localRig.updateDashDisplay(
      {
        speedKmh: out.speedKmh,
        gearLabel: dashGear,
        rpmRatio: out.rpmRatio,
        rpmValue: out.rpmValue,
        isIdleMode: false,
      },
      nowMs
    );

    // Sync 5-speed gearbox shifts, engine RPM & serrated *brrrrrt* kerb / rough off-track rumble into Web Audio!
    if (out.shiftEvent) {
      this.sound.triggerShift(out.shiftEvent);
    }
    this.sound.updateDriving(
      true,
      out.speedNorm,
      out.rpmRatio,
      controls.throttle,
      out.slipIntensity,
      out.isOnKerb || out.isOffTrack ? out.kerbRumbleIntensity : 0,
      out.isBottomingOut,
      out.speedKmh
    );
    if (out.wallImpactStrength > 0.1) {
      this.sound.playWallBump(out.wallImpactStrength);
    }

    // Android haptic kerb buzz ([45, 25] ms pattern every 85ms while on red-and-white kerbs)
    if (out.isOnKerb && nowMs - this.lastKerbVibrateMs >= 85) {
      this.lastKerbVibrateMs = nowMs;
      try {
        navigator.vibrate?.([45, 25]);
      } catch {
        // Ignore on unsupported browsers (e.g. iOS Safari)
      }
    }

    // Drift smoke puffs, gravel spray & kerb bottom-out sparks
    this.emitDustAccum += dt;
    if (this.emitDustAccum > 0.032) {
      if (out.isBottomingOut) {
        this.emitDustAccum = 0;
        this.tmpVec.set(0, 0.08, 0.25).applyQuaternion(out.quaternion).add(out.position);
        this.particles.emit(this.tmpVec, true);
        this.tmpVec.set(0, 0.08, -0.35).applyQuaternion(out.quaternion).add(out.position);
        this.particles.emit(this.tmpVec, true);
      } else if (out.slipIntensity > 0.22 || (out.surface === 'gravel' && out.speedKmh > 16)) {
        this.emitDustAccum = 0;
        this.tmpVec.set(-0.6, 0.08, 0.68).applyQuaternion(out.quaternion).add(out.position);
        this.particles.emit(this.tmpVec, false);
        this.tmpVec.set(0.6, 0.08, 0.68).applyQuaternion(out.quaternion).add(out.position);
        this.particles.emit(this.tmpVec, false);
      }
    }

    if (this.phase === 'racing' || this.phase === 'qualifying') {
      this.checkOrderedCheckpoints(nowMs);
    }

    // Multi-Camera System: Chase Cam, Close Action Cam, FPP Helmet Cam, T-Cam TV Pod (+ kerb camera shake!)
    this.updateDrivingCamera(
      dt,
      nowMs,
      out.position,
      out.quaternion,
      out.speedNorm,
      out.steerAngleRad,
      out.signedSlipRad,
      out.isDrifting,
      out.driftBoostActive,
      out.kerbRumbleIntensity
    );

    // Broadcast 20 Hz throttled compact telemetry (reuses single pre-allocated packet object!)
    const prog = this.computeProgressScore(this.currentLap, this.nextCpIndex, out.position);
    const pkt = this.tmpTelemetryPacket;
    pkt.id = this.localId;
    pkt.name = this.localName;
    pkt.color = this.localColor;
    pkt.x = Math.round(out.position.x * 100) / 100;
    pkt.y = Math.round(out.position.y * 100) / 100;
    pkt.z = Math.round(out.position.z * 100) / 100;
    pkt.vx = Math.round(this.physics.velocity.x * 20) / 20;
    pkt.vz = Math.round(this.physics.velocity.z * 20) / 20;
    pkt.yaw = Math.round(this.physics.yaw * 1000) / 1000;
    pkt.steer = Math.round(out.steerAngleRad * 100) / 100;
    pkt.speed = Math.round(out.forwardSpeedMs * 10) / 10;
    pkt.lap = this.currentLap;
    pkt.sector = this.nextCpIndex;
    pkt.t = Math.round(nowMs);
    pkt.sl = Math.round(out.slipIntensity * 100) / 100;
    pkt.prog = Math.round(prog);
    pkt.fin = this.localFinished;
    pkt.finMs = Math.round(this.localFinishTotalMs);
    pkt.bestMs = Math.round(this.bestLapMs ?? 0);
    pkt.rh = this.localTuning.rideHeight;
    pkt.rw = this.localTuning.rearWing;
    this.callbacks.onSendTelemetry(pkt, false);

    if (nowMs - this.lastHudEmit > 50) {
      this.lastHudEmit = nowMs;
      const isQuali = this.phase === 'qualifying';
      const timingTower = this.buildTimingTower(isQuali);
      const myEntry = timingTower.find((t) => t.isLocal);
      const qualiSecLeft = isQuali
        ? Math.max(0, Math.ceil((this.qualiEndsAtMs - Date.now()) / 1000))
        : 0;

      this.callbacks.onHudUpdate({
        phase: this.phase,
        speedKmh: out.speedKmh,
        gearLabel: out.gearLabel,
        rpmRatio: out.rpmRatio,
        rpmValue: out.rpmValue,
        lap: isQuali ? Math.min(QUALI_TARGET_LAPS, this.qualiCompletedLaps + 1) : this.currentLap,
        totalLaps: isQuali ? QUALI_TARGET_LAPS : TOTAL_LAPS,
        qualiSecondsLeft: qualiSecLeft,
        position: myEntry?.position ?? 1,
        totalRacers: timingTower.length,
        raceTimeMs: this.phase === 'racing' ? Math.max(0, nowMs - this.raceStartTimeMs) : 0,
        currentLapMs:
          this.phase === 'racing' || isQuali ? Math.max(0, nowMs - this.lapStartTimeMs) : 0,
        bestLapMs: isQuali ? this.qualiBestLapMs : this.bestLapMs,
        checkpointIndex: this.nextCpIndex,
        totalCheckpoints: this.assets.checkpoints.length,
        isDrifting: out.isDrifting,
        isBottomingOut: out.isBottomingOut,
        countdownValue: this.countdownValue,
        checkpointFlash: this.checkpointFlash,
        cameraMode: this.cameraMode,
        cameraToast: this.cameraToast,
        minimapRacers: this.collectMinimapRacers(),
        proximity: this.computeProximityAlert(),
        timingTower,
      });
    }
  }

  private collectMinimapRacers(): MinimapRacer[] {
    const out: MinimapRacer[] = [
      {
        id: this.localId,
        x: this.physics.position.x,
        z: this.physics.position.z,
        yaw: this.physics.yaw,
        color: this.localColor,
        isLocal: true,
      },
    ];
    for (const rem of this.remotes.values()) {
      if (!rem.rig.root.visible) continue;
      this.tmpProxFwd.set(0, 0, -1).applyQuaternion(rem.rig.root.quaternion);
      out.push({
        id: rem.id,
        x: rem.rig.root.position.x,
        z: rem.rig.root.position.z,
        yaw: Math.atan2(-this.tmpProxFwd.x, -this.tmpProxFwd.z),
        color: rem.color,
        isLocal: false,
      });
    }
    return out;
  }

  private resolveMultiplayerKartCollisions(nowMs: number): void {
    for (const rem of this.remotes.values()) {
      if (!rem.rig.root.visible) continue;
      // Ignore stale/disconnected remote ghosts
      if (nowMs - rem.lastSeenAt > 1200) continue;

      const dx = this.physics.position.x - rem.rig.root.position.x;
      const dz = this.physics.position.z - rem.rig.root.position.z;
      const distSq = dx * dx + dz * dz;
      if (distSq >= KART_MIN_CONTACT_DIST_SQ || distSq < 1e-6) continue;

      const dist = Math.sqrt(distSq);
      const nx = dx / dist;
      const nz = dz / dist;
      const overlap = KART_MIN_CONTACT_DIST - dist;

      const bumpStrength = this.physics.applySoftKartBump(
        nx,
        nz,
        overlap,
        rem.renderVx,
        rem.renderVz
      );
      if (bumpStrength > 0.14) {
        this.sound.playWallBump(bumpStrength * 0.65);
      }
    }
  }

  private computeProximityAlert(): ProximityAlert {
    const alert = this.tmpProximity;
    alert.left = 'none';
    alert.center = 'none';
    alert.right = 'none';
    if (this.remotes.size === 0) return alert;

    this.tmpProxFwd.set(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.tmpProxFwd.y = 0;
    this.tmpProxFwd.normalize();
    this.tmpProxRight.set(1, 0, 0).applyQuaternion(this.physics.quaternion);
    this.tmpProxRight.y = 0;
    this.tmpProxRight.normalize();

    const bump = (cur: 'none' | 'amber' | 'red', next: 'amber' | 'red'): 'amber' | 'red' =>
      cur === 'red' || next === 'red' ? 'red' : 'amber';

    for (const rem of this.remotes.values()) {
      if (!rem.rig.root.visible) continue;
      this.tmpProxRel.subVectors(rem.rig.root.position, this.physics.position);
      this.tmpProxRel.y = 0;
      const fwdDist = this.tmpProxRel.dot(this.tmpProxFwd);
      const rightDist = this.tmpProxRel.dot(this.tmpProxRight);
      const dist = Math.hypot(fwdDist, rightDist);

      // Alert whenever another kart is within 14m directly behind or alongside us
      if (dist <= 14.0 && fwdDist <= 1.8) {
        const level: 'amber' | 'red' = dist <= 6.8 ? 'red' : 'amber';
        if (rightDist < -1.25) {
          alert.left = bump(alert.left, level);
        } else if (rightDist > 1.25) {
          alert.right = bump(alert.right, level);
        } else {
          alert.center = bump(alert.center, level);
        }
      }
    }
    return alert;
  }

  private formatShortTime(ms: number): string {
    const totalCs = Math.floor(ms / 10);
    const cs = totalCs % 100;
    const totalSec = Math.floor(totalCs / 100);
    const sec = totalSec % 60;
    const min = Math.floor(totalSec / 60);
    return `${min}:${String(sec).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
  }

  private buildTimingTower(isQuali: boolean): TimingTowerEntry[] {
    if (isQuali) {
      const standings = this.getQualiStandings();
      const poleMs = standings[0]?.bestLapMs ?? 0;
      return standings.map((s) => {
        let gapText = 'OUT LAP';
        if (s.bestLapMs > 0) {
          if (s.position === 1 || poleMs <= 0) {
            gapText = this.formatShortTime(s.bestLapMs);
          } else {
            gapText = `+${((s.bestLapMs - poleMs) / 1000).toFixed(2)}s`;
          }
        }
        return {
          playerId: s.playerId,
          name: s.name,
          color: s.color,
          position: s.position,
          gapText,
          isLocal: s.isLocal,
        };
      });
    }

    const rankings = this.getLiveResults();
    const localProg = this.computeProgressScore(this.currentLap, this.nextCpIndex, this.physics.position);
    const progMap = new Map<string, number>();
    progMap.set(this.localId, localProg);
    for (const rem of this.remotes.values()) {
      progMap.set(rem.id, rem.prog);
    }

    const leader = rankings[0];
    const leaderProg = leader ? (progMap.get(leader.playerId) ?? 0) : 0;
    const lapProgUnit = Math.max(100, this.assets.track.totalLength);

    return rankings.map((r) => {
      let gapText = 'LEADER';
      if (r.position > 1 && leader) {
        if (r.finished && leader.finished) {
          gapText = `+${Math.max(0, (r.totalTimeMs - leader.totalTimeMs) / 1000).toFixed(2)}s`;
        } else {
          const diffProg = Math.max(0, leaderProg - (progMap.get(r.playerId) ?? 0));
          if (diffProg >= lapProgUnit) {
            const lapsDown = Math.floor(diffProg / lapProgUnit);
            gapText = `+${lapsDown} LAP`;
          } else {
            // Convert exact meters behind leader into realistic gap seconds (~30 m/s average GP pace)
            const estSec = diffProg / 30.0;
            gapText = `+${estSec.toFixed(2)}s`;
          }
        }
      }
      return {
        playerId: r.playerId,
        name: r.name,
        color: r.color,
        position: r.position,
        gapText,
        isLocal: r.isLocal,
      };
    });
  }

  private updateDrivingCamera(
    dt: number,
    nowMs: number,
    kartPos: THREE.Vector3,
    kartQuat: THREE.Quaternion,
    speedNorm: number,
    steerRad: number,
    signedSlipRad: number,
    isDrifting: boolean,
    driftBoostActive: boolean,
    kerbRumbleIntensity: number
  ): void {
    const fwd = this.tmpVec.set(0, 0, -1).applyQuaternion(kartQuat);
    const right = this.tmpRight.set(1, 0, 0).applyQuaternion(kartQuat);
    const up = this.tmpUp.set(0, 1, 0).applyQuaternion(kartQuat);

    // Unmistakable high-frequency kerb bounce (±0.035m) & camera roll jitter (±1.4 deg) across all 4 cameras!
    const speedRatio = Math.max(0.35, speedNorm);
    const kerbWave = kerbRumbleIntensity > 0 ? Math.sin(nowMs * 0.09 * speedRatio) : 0;
    const kerbWaveRoll = kerbRumbleIntensity > 0 ? Math.sin(nowMs * 0.09 * speedRatio * 1.18 + 0.7) : 0;
    const kerbBounceY = kerbWave * 0.035 * kerbRumbleIntensity;
    const kerbShakeX = kerbWaveRoll * 0.018 * kerbRumbleIntensity;
    const kerbRollRad = kerbWaveRoll * THREE.MathUtils.degToRad(1.4) * kerbRumbleIntensity;

    let targetFov = BASE_RACE_FOV + speedNorm * (MAX_RACE_FOV - BASE_RACE_FOV) + (driftBoostActive ? 2.5 : 0);

    if (this.cameraMode === 'fpp') {
      // 3. FPP Helmet Cam: mounted right at driver's eye level inside cockpit (follows Ride Height & kerb bounce!)
      const vib = speedNorm * speedNorm;
      const vibX = Math.sin(nowMs * 0.055) * 0.0035 * vib + kerbShakeX * 0.6;
      const vibY = Math.cos(nowMs * 0.078) * 0.004 * vib + kerbBounceY * 0.85;
      this.tmpLocalMount.set(vibX, 0.425 + vibY, 0.085);
      this.localRig.getChassisLocalPointWorld(this.tmpLocalMount, this.camPos);

      // Subtle head-look yaw (~7.5 deg into corners) and slight horizon roll (~3 deg + ±1.4 deg kerb rattle!)
      const turnNorm = THREE.MathUtils.clamp(steerRad / 0.36, -1, 1);
      const targetYaw = turnNorm * THREE.MathUtils.degToRad(7.5);
      const targetRoll =
        turnNorm * THREE.MathUtils.degToRad(3.0) +
        Math.sin(nowMs * 0.042) * 0.004 * vib +
        kerbRollRad;
      const headSmooth = 1 - Math.exp(-10 * dt);
      this.fppLookYaw += (targetYaw - this.fppLookYaw) * headSmooth;
      this.fppHorizonRoll += (targetRoll - this.fppHorizonRoll) * headSmooth;

      this.tmpEulerCam.set(THREE.MathUtils.degToRad(-5.5), this.fppLookYaw, this.fppHorizonRoll, 'YXZ');
      this.tmpQuatLook.setFromEuler(this.tmpEulerCam);
      this.tmpQuatCam.copy(kartQuat).multiply(this.tmpQuatLook);

      this.camera.position.copy(this.camPos);
      this.camera.quaternion.copy(this.tmpQuatCam);
      targetFov = 70 + speedNorm * 8 + (driftBoostActive ? 2.5 : 0);
    } else if (this.cameraMode === 'tcam') {
      // 4. T-Cam (Roll-Hoop TV Pod): classic Formula broadcast view showing the turning helmet & full front end
      this.tmpLocalMount.set(kerbShakeX * 0.7, 0.84 + kerbBounceY * 0.9, 1.05);
      this.localRig.getChassisLocalPointWorld(this.tmpLocalMount, this.tmpVec2);
      this.camPos.lerp(this.tmpVec2, 1 - Math.exp(-24 * dt));

      this.tmpDesiredLook
        .copy(kartPos)
        .addScaledVector(fwd, 6.5)
        .addScaledVector(up, 0.22);
      this.camLook.lerp(this.tmpDesiredLook, 1 - Math.exp(-22 * dt));

      this.camera.up.copy(up).lerp(WORLD_UP, 0.65).normalize();
      this.camera.position.copy(this.camPos);
      this.camera.lookAt(this.camLook);
      if (kerbRollRad !== 0) this.camera.rotateZ(kerbRollRad);
      targetFov = 68 + speedNorm * 10 + (driftBoostActive ? 2.0 : 0);
    } else if (this.cameraMode === 'close') {
      // 2. Close Action Cam: lower, closer behind rear wing with wider FOV for visceral speed!
      const targetSwing = THREE.MathUtils.clamp(
        steerRad * (isDrifting ? 1.85 : 0.8) + signedSlipRad * 1.1,
        -0.95,
        0.95
      );
      this.camSwing += (targetSwing - this.camSwing) * (1 - Math.exp(-6.5 * dt));

      const followDist = 3.35 + speedNorm * 0.45 + (driftBoostActive ? 0.25 : 0);
      const followHeight = 1.38 + speedNorm * 0.12;

      this.tmpVec2
        .copy(kartPos)
        .addScaledVector(fwd, -followDist)
        .addScaledVector(right, this.camSwing);
      this.tmpVec2.y += followHeight;

      this.tmpDesiredLook
        .copy(kartPos)
        .addScaledVector(fwd, 6.2)
        .addScaledVector(right, -this.camSwing * 0.45);
      this.tmpDesiredLook.y += 0.62;

      this.camPos.lerp(this.tmpVec2, 1 - Math.exp(-12.5 * dt));
      this.camLook.lerp(this.tmpDesiredLook, 1 - Math.exp(-16.0 * dt));

      this.camera.up.set(0, 1, 0);
      this.camera.position.copy(this.camPos).addScaledVector(right, kerbShakeX).addScaledVector(up, kerbBounceY);
      this.camera.lookAt(this.camLook);
      if (kerbRollRad !== 0) this.camera.rotateZ(kerbRollRad);
      targetFov = 68 + speedNorm * 12 + (driftBoostActive ? 3.0 : 0);
    } else {
      // 1. Chase Cam (Default): smooth dynamic third-person view behind kart with drift apex swing-out
      const targetSwing = THREE.MathUtils.clamp(
        steerRad * (isDrifting ? 2.6 : 1.1) + signedSlipRad * 1.4,
        -1.35,
        1.35
      );
      this.camSwing += (targetSwing - this.camSwing) * (1 - Math.exp(-5.5 * dt));

      const followDist = 5.1 + speedNorm * 0.85 + (driftBoostActive ? 0.35 : 0);
      const followHeight = 2.22 + speedNorm * 0.18;

      this.tmpVec2
        .copy(kartPos)
        .addScaledVector(fwd, -followDist)
        .addScaledVector(right, this.camSwing);
      this.tmpVec2.y += followHeight;

      this.tmpDesiredLook
        .copy(kartPos)
        .addScaledVector(fwd, 5.8)
        .addScaledVector(right, -this.camSwing * 0.55);
      this.tmpDesiredLook.y += 0.72;

      this.camPos.lerp(this.tmpVec2, 1 - Math.exp(-9.5 * dt));
      this.camLook.lerp(this.tmpDesiredLook, 1 - Math.exp(-13.5 * dt));

      this.camera.up.set(0, 1, 0);
      this.camera.position.copy(this.camPos).addScaledVector(right, kerbShakeX).addScaledVector(up, kerbBounceY);
      this.camera.lookAt(this.camLook);
      if (kerbRollRad !== 0) this.camera.rotateZ(kerbRollRad);
    }

    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov += (targetFov - this.camera.fov) * (1 - Math.exp(-7.0 * dt));
      this.camera.updateProjectionMatrix();
    }
  }

  /**
   * 100ms Snapshot Interpolation Buffer for remote karts:
   * - Renders each remote kart at `renderTime = now - 100ms`
   * - Velocity-weighted Cubic Hermite interpolation for (x, y, z)
   * - Shortest-arc angle interpolation (atan2(sin, cos)) for yaw (zero 360-deg corner flips)
   * - Damped velocity extrapolation for late packets up to 300ms
   * - Clean snap on >8m divergence (respawn or major lag spike)
   * - Full remote animation: 4 rotating wheels, front steering angle, chassis pitch/roll, contact shadow
   */
  private updateRemoteKarts(dt: number, nowMs: number): void {
    const safeDt = Math.min(Math.max(dt, 0.001), 0.05);
    const renderTime = nowMs - INTERP_DELAY_MS;
    const microBlend = 1 - Math.exp(-26.0 * safeDt);
    const suspSmooth = 1 - Math.exp(-10.0 * safeDt);

    for (const rem of this.remotes.values()) {
      if (!rem.rig.root.visible) continue;

      const count = rem.snapshotCount;
      if (count === 0) {
        rem.rig.applyRawTuningVisuals(rem.chassisYOffset, rem.rearWingPitchRad, 0, 0);
        rem.rig.updateKinematics(0, 0, safeDt);
        continue;
      }

      const snaps = rem.snapshots;
      let targetX: number;
      let targetY: number;
      let targetZ: number;
      let targetYaw: number;
      let targetSpeed: number;
      let targetSteer: number;
      let targetVx: number;
      let targetVz: number;
      let forceSnap = false;

      const oldest = snaps[0];
      const latest = snaps[count - 1];

      if (count >= 2 && renderTime >= oldest.receivedAt && renderTime <= latest.receivedAt) {
        // Find the two bracketing snapshots [s0, s1] around renderTime
        let idx = 0;
        for (let i = 0; i < count - 1; i++) {
          if (snaps[i].receivedAt <= renderTime && renderTime <= snaps[i + 1].receivedAt) {
            idx = i;
            break;
          }
        }
        const s0 = snaps[idx];
        const s1 = snaps[idx + 1];
        const segDx = s1.x - s0.x;
        const segDz = s1.z - s0.z;
        const segDistSq = segDx * segDx + segDz * segDz;

        if (segDistSq > SNAP_DIVERGENCE_SQ) {
          targetX = s1.x;
          targetY = s1.y;
          targetZ = s1.z;
          targetYaw = s1.yaw;
          targetSpeed = s1.speed;
          targetSteer = s1.steer;
          targetVx = s1.vx;
          targetVz = s1.vz;
          forceSnap = true;
        } else {
          const spanMs = Math.max(1, s1.receivedAt - s0.receivedAt);
          const u = THREE.MathUtils.clamp((renderTime - s0.receivedAt) / spanMs, 0, 1);
          const spanSec = Math.min(0.4, spanMs / 1000);

          // Cubic Hermite basis functions
          const u2 = u * u;
          const u3 = u2 * u;
          const h00 = 2 * u3 - 3 * u2 + 1;
          const h10 = u3 - 2 * u2 + u;
          const h01 = -2 * u3 + 3 * u2;
          const h11 = u3 - u2;

          // Velocity-weighted tangents clamped to prevent overshoot during hard braking
          const segDist = Math.sqrt(segDistSq);
          const maxTan = Math.max(2.5, segDist * 1.8);
          const m0x = THREE.MathUtils.clamp(s0.vx * spanSec, -maxTan, maxTan);
          const m1x = THREE.MathUtils.clamp(s1.vx * spanSec, -maxTan, maxTan);
          const m0z = THREE.MathUtils.clamp(s0.vz * spanSec, -maxTan, maxTan);
          const m1z = THREE.MathUtils.clamp(s1.vz * spanSec, -maxTan, maxTan);

          targetX = h00 * s0.x + h10 * m0x + h01 * s1.x + h11 * m1x;
          targetZ = h00 * s0.z + h10 * m0z + h01 * s1.z + h11 * m1z;
          targetY = Math.max(0, s0.y + (s1.y - s0.y) * u);
          targetYaw = s0.yaw + shortestAngleDelta(s0.yaw, s1.yaw) * u;
          targetSpeed = s0.speed + (s1.speed - s0.speed) * u;
          targetSteer = s0.steer + (s1.steer - s0.steer) * u;
          targetVx = s0.vx + (s1.vx - s0.vx) * u;
          targetVz = s0.vz + (s1.vz - s0.vz) * u;
        }
      } else if (renderTime > latest.receivedAt) {
        // Late packet jitter: gently extrapolate using (vx, vz) with exponential velocity damping up to 300ms
        const extraMs = Math.min(MAX_EXTRAPOLATION_MS, renderTime - latest.receivedAt);
        const extraSec = extraMs / 1000;
        const velDecay = Math.exp(-EXTRAP_DAMPING_K * extraSec);
        const dampedDisp = (1 - velDecay) / EXTRAP_DAMPING_K;

        targetX = latest.x + latest.vx * dampedDisp;
        targetZ = latest.z + latest.vz * dampedDisp;
        targetY = Math.max(0, latest.y);
        targetYaw = latest.yaw;
        targetSpeed = latest.speed * velDecay;
        targetSteer = latest.steer * velDecay;
        targetVx = latest.vx * velDecay;
        targetVz = latest.vz * velDecay;
      } else {
        // Buffer warm-up (first ~100ms after first packet): hold cleanly at earliest buffered snapshot
        targetX = oldest.x;
        targetY = Math.max(0, oldest.y);
        targetZ = oldest.z;
        targetYaw = oldest.yaw;
        targetSpeed = oldest.speed;
        targetSteer = oldest.steer;
        targetVx = oldest.vx;
        targetVz = oldest.vz;
      }

      // Snap cleanly if current rendered position diverges > 8m from target (respawn or major lag spike)
      const curPos = rem.rig.root.position;
      const curDx = targetX - curPos.x;
      const curDz = targetZ - curPos.z;
      if (forceSnap || curDx * curDx + curDz * curDz > SNAP_DIVERGENCE_SQ) {
        curPos.set(targetX, targetY, targetZ);
        rem.renderYaw = targetYaw;
        rem.prevRenderYaw = targetYaw;
      } else {
        curPos.x += curDx * microBlend;
        curPos.y = targetY; // Keep grounded contact shadow flush on asphalt
        curPos.z += curDz * microBlend;
        rem.renderYaw += shortestAngleDelta(rem.renderYaw, targetYaw) * microBlend;
      }

      this.tmpRemoteQuat.setFromAxisAngle(WORLD_UP, rem.renderYaw);
      rem.rig.root.quaternion.copy(this.tmpRemoteQuat);

      // Derive authentic remote chassis pitch (accel/braking) & roll (cornering G) from interpolated telemetry
      const ax = THREE.MathUtils.clamp((targetSpeed - rem.prevRenderSpeed) / safeDt, -20, 12);
      const yawRate = THREE.MathUtils.clamp(
        shortestAngleDelta(rem.prevRenderYaw, rem.renderYaw) / safeDt,
        -4.5,
        4.5
      );
      const ay = THREE.MathUtils.clamp(targetSpeed * yawRate, -20, 20);
      const targetPitch = THREE.MathUtils.clamp(ax * 0.0032, -0.06, 0.044);
      const targetRoll = THREE.MathUtils.clamp(-ay * 0.0038, -0.072, 0.072);
      rem.chassisPitchRad += (targetPitch - rem.chassisPitchRad) * suspSmooth;
      rem.chassisRollRad += (targetRoll - rem.chassisRollRad) * suspSmooth;

      rem.rig.applyRawTuningVisuals(
        rem.chassisYOffset,
        rem.rearWingPitchRad,
        rem.chassisPitchRad,
        rem.chassisRollRad
      );

      // Animate 4 rotating wheels, front steering angle, steering wheel & driver helmet apex look!
      rem.rig.updateKinematics(targetSpeed, targetSteer, safeDt);

      // Subtle remote tire smoke when opponent drifts hard
      if (rem.slip > 0.35 && Math.abs(targetSpeed) > 8) {
        rem.dustAccum += safeDt;
        if (rem.dustAccum > 0.075) {
          rem.dustAccum = 0;
          this.tmpVec.set(0, 0.08, 0.68).applyQuaternion(this.tmpRemoteQuat).add(curPos);
          this.particles.emit(this.tmpVec, false);
        }
      }

      rem.renderSpeed = targetSpeed;
      rem.renderSteer = targetSteer;
      rem.renderVx = targetVx;
      rem.renderVz = targetVz;
      rem.prevRenderSpeed = targetSpeed;
      rem.prevRenderYaw = rem.renderYaw;
    }
  }

  public dispose(): void {
    cancelAnimationFrame(this.animFrameId);
    if (this.resizeDelayHandle !== null) {
      window.clearTimeout(this.resizeDelayHandle);
    }
    window.removeEventListener('resize', this.onViewportResize);
    window.removeEventListener('orientationchange', this.onViewportResize);
    window.visualViewport?.removeEventListener('resize', this.onViewportResize);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.input.dispose();
    this.localRig.dispose();
    this.particles.dispose();
    for (const rem of this.remotes.values()) {
      rem.rig.dispose();
    }
    this.mirrorTarget.dispose();
    this.mirrorQuadGeo.dispose();
    this.mirrorQuadMat.dispose();
    this.renderer.dispose();
  }
}
