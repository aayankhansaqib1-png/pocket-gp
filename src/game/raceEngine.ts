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
import { KartRig } from './kartRig';
import { KartPhysics } from './physics';
import { computeDerivedStats, DEFAULT_TUNING } from './tuning';
import { InputManager, isIOSDevice, isTouchDevice } from './input';
import { SoundEngine } from './audio';
import { ParticlePool } from './particles';
import type { FinishPayload, QualiLapPayload } from '../net/multiplayer';

interface RemoteRacer {
  id: string;
  name: string;
  color: string;
  rig: KartRig;
  targetPos: THREE.Vector3;
  targetQuat: THREE.Quaternion;
  speed: number;
  steer: number;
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
}

export interface RaceEngineCallbacks {
  onHudUpdate: (hud: HudSnapshot) => void;
  onLocalFinish: (result: { totalTimeMs: number; bestLapMs: number; topSpeedKmh: number; results: RaceResult[] }) => void;
  onLocalQualiLap?: (payload: QualiLapPayload) => void;
  onSendTelemetry: (packet: TelemetryPacket) => void;
  getMirrorBezelRect?: () => DOMRect | null;
}

const POINTS_TABLE = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1];
const BASE_RACE_FOV = 60;
const MAX_RACE_FOV = 72;
const CAMERA_ORDER: CameraMode[] = ['chase', 'close', 'fpp', 'tcam'];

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

  // Countdown state
  private countdownTimer = 0;
  private lastCountdownStep = -1;
  private countdownValue: number | 'GO' | null = null;
  private goBannerTimer = 0;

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
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
  }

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

  public setPhase(next: GamePhase, spawnIndex = 0, qualiEndsAtMs = 0): void {
    this.phase = next;

    if (next === 'lobby' || next === 'garage') {
      this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
      this.localRig.setDriverHeadVisible(true);
      this.placeKartInShowcase();
      this.orbitDist = next === 'garage' ? 3.55 : 3.75;
      this.orbitPitch = next === 'garage' ? 0.24 : 0.26;
    } else if (next === 'qualifying') {
      this.beginQualifyingSession(spawnIndex, qualiEndsAtMs);
    } else if (next === 'quali_results') {
      this.sound.updateDriving(false, 0, 0, 0, 0, 0, false);
      this.localRig.setDriverHeadVisible(true);
      this.orbitDist = 3.9;
      this.orbitPitch = 0.25;
    } else if (next === 'countdown') {
      this.beginRaceCountdown(spawnIndex);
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
    this.qualiEndsAtMs = qualiEndsAtMs;
    this.qualiCompletedLaps = 0;
    this.qualiBestLapMs = null;
    this.qualiSectorTimesMs = [];
    this.remoteQualiTimes.clear();
    for (const rem of this.remotes.values()) {
      rem.qualiBestMs = 0;
      rem.qualiLaps = 0;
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
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(fwd, -5.6);
    this.camPos.y += 2.45;
    this.camLook.copy(this.physics.position).addScaledVector(fwd, 5.5);
    this.camLook.y += 0.72;
    this.camera.fov = BASE_RACE_FOV;
    this.camera.updateProjectionMatrix();
  }

  private beginRaceCountdown(spawnIndex: number): void {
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
    this.raceTopSpeedKmh = 0;
    this.remoteFinishTimes.clear();
    this.checkpointFlash = null;
    this.checkpointFlashTimer = 0;

    // 3-2-1-GO sequence
    this.countdownTimer = 3.2;
    this.lastCountdownStep = 4;
    this.countdownValue = 3;
    this.goBannerTimer = 0;

    // Snap chase camera cleanly behind kart on starting grid and sync helmet visibility
    this.applyCameraModeVisibility();
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(this.physics.quaternion);
    this.camPos.copy(this.physics.position).addScaledVector(fwd, -5.6);
    this.camPos.y += 2.45;
    this.camLook.copy(this.physics.position).addScaledVector(fwd, 5.5);
    this.camLook.y += 0.72;
    this.camera.fov = BASE_RACE_FOV;
    this.camera.updateProjectionMatrix();
  }

  public syncLobbyPlayers(players: PlayerMeta[]): void {
    const activeIds = new Set(players.map((p) => p.id));
    for (const [id, remote] of this.remotes) {
      if (!activeIds.has(id)) {
        this.scene.remove(remote.rig.root);
        remote.rig.dispose();
        this.remotes.delete(id);
      }
    }

    for (const p of players) {
      if (p.id === this.localId) continue;
      let rem = this.remotes.get(p.id);
      if (!rem) {
        const rig = new KartRig(this.assets.kartTemplate, p.color, true);
        rig.setNameplate(p.name, p.color);
        const slot = this.assets.spawns[p.spawnIndex % Math.max(1, this.assets.spawns.length)] ?? this.assets.startFinish;
        rig.root.position.copy(slot.position);
        rig.root.quaternion.copy(slot.quaternion);
        this.scene.add(rig.root);

        rem = {
          id: p.id,
          name: p.name,
          color: p.color,
          rig,
          targetPos: slot.position.clone(),
          targetQuat: slot.quaternion.clone(),
          speed: 0,
          steer: 0,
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
        };
        this.remotes.set(p.id, rem);
      } else {
        rem.name = p.name;
        rem.color = p.color;
        rem.rig.setColor(p.color);
        rem.rig.setNameplate(p.name, p.color);
      }
      rem.rig.root.visible =
      this.phase === 'qualifying' ||
      this.phase === 'countdown' ||
      this.phase === 'racing' ||
      this.phase === 'podium';
    }
  }

  public ingestRemoteTelemetry(pkt: TelemetryPacket): void {
    if (pkt.id === this.localId) return;
    let rem = this.remotes.get(pkt.id);
    if (!rem) {
      const rig = new KartRig(this.assets.kartTemplate, pkt.color, true);
      rig.setNameplate(pkt.name, pkt.color);
      rig.root.position.set(pkt.p[0], pkt.p[1], pkt.p[2]);
      rig.root.quaternion.set(pkt.q[0], pkt.q[1], pkt.q[2], pkt.q[3]);
      this.scene.add(rig.root);
      rem = {
        id: pkt.id,
        name: pkt.name,
        color: pkt.color,
        rig,
        targetPos: new THREE.Vector3(pkt.p[0], pkt.p[1], pkt.p[2]),
        targetQuat: new THREE.Quaternion(pkt.q[0], pkt.q[1], pkt.q[2], pkt.q[3]),
        speed: pkt.v,
        steer: pkt.st,
        slip: pkt.sl,
        lap: pkt.lap,
        cp: pkt.cp,
        prog: pkt.prog,
        finished: pkt.fin,
        finishMs: pkt.finMs,
        bestLapMs: pkt.bestMs,
        qualiBestMs: 0,
        qualiLaps: 0,
        lastSeenAt: performance.now(),
      };
      this.remotes.set(pkt.id, rem);
    } else {
      rem.targetPos.set(pkt.p[0], pkt.p[1], pkt.p[2]);
      rem.targetQuat.set(pkt.q[0], pkt.q[1], pkt.q[2], pkt.q[3]);
      rem.speed = pkt.v;
      rem.steer = pkt.st;
      rem.slip = pkt.sl;
      rem.lap = pkt.lap;
      rem.cp = pkt.cp;
      rem.prog = pkt.prog;
      rem.finished = pkt.fin;
      rem.finishMs = pkt.finMs;
      rem.bestLapMs = pkt.bestMs;
      rem.lastSeenAt = performance.now();
    }

    rem.rig.root.visible =
      this.phase === 'qualifying' ||
      this.phase === 'countdown' ||
      this.phase === 'racing' ||
      this.phase === 'podium';
    const remStats = computeDerivedStats({
      rideHeight: pkt.rh,
      rearWing: pkt.rw,
      finalDrive: 50,
      tirePressure: 50,
    });
    rem.rig.applyTuningVisuals(remStats);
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
    const q = this.assets.track.queryPoint(pos.x, pos.z);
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

    this.updateRemoteKarts(dt);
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
        this.raceStartTimeMs = nowMs;
        this.lapStartTimeMs = nowMs;
        this.sound.playCountdownBeep(true);
      }
    } else if (this.goBannerTimer > 0) {
      this.goBannerTimer -= dt;
      if (this.goBannerTimer <= 0) {
        this.countdownValue = null;
      }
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

    // Broadcast 20 Hz throttled telemetry
    const prog = this.computeProgressScore(this.currentLap, this.nextCpIndex, out.position);
    this.callbacks.onSendTelemetry({
      id: this.localId,
      name: this.localName,
      color: this.localColor,
      p: [
        Math.round(out.position.x * 100) / 100,
        Math.round(out.position.y * 100) / 100,
        Math.round(out.position.z * 100) / 100,
      ],
      q: [
        Math.round(out.quaternion.x * 1000) / 1000,
        Math.round(out.quaternion.y * 1000) / 1000,
        Math.round(out.quaternion.z * 1000) / 1000,
        Math.round(out.quaternion.w * 1000) / 1000,
      ],
      v: Math.round(out.forwardSpeedMs * 10) / 10,
      st: Math.round(out.steerAngleRad * 100) / 100,
      sl: Math.round(out.slipIntensity * 100) / 100,
      lap: this.currentLap,
      cp: this.nextCpIndex,
      prog: Math.round(prog),
      fin: this.localFinished,
      finMs: Math.round(this.localFinishTotalMs),
      bestMs: Math.round(this.bestLapMs ?? 0),
      rh: this.localTuning.rideHeight,
      rw: this.localTuning.rearWing,
    });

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

  private computeProximityAlert(): ProximityAlert {
    const alert: ProximityAlert = { left: 'none', center: 'none', right: 'none' };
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

      this.camera.up.copy(up).lerp(new THREE.Vector3(0, 1, 0), 0.65).normalize();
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

  private updateRemoteKarts(dt: number): void {
    const smoothPos = 1 - Math.exp(-14.0 * dt);
    const smoothRot = 1 - Math.exp(-14.0 * dt);

    for (const rem of this.remotes.values()) {
      rem.rig.root.position.lerp(rem.targetPos, smoothPos);
      rem.rig.root.quaternion.slerp(rem.targetQuat, smoothRot);
      // Smoothly animates remote wheels, steering wheel, AND rival driver_head yaw + roll lean!
      rem.rig.updateKinematics(rem.speed, rem.steer, dt);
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
