import * as THREE from 'three';

export interface TrackMarker {
  name: string;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  forward: THREE.Vector3;
  up: THREE.Vector3;
  right: THREE.Vector3;
  yaw: number;
  /** Arc-length distance along spline in meters (0..totalLength) */
  s: number;
}

export interface MinimapTrackData {
  /** Ordered closed-loop centerline points in world XZ */
  points: { x: number; z: number }[];
  startFinish: { x: number; z: number; nx: number; nz: number };
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export type TrackSurfaceType = 'asphalt' | 'kerb' | 'chicane_kerb' | 'gravel' | 'grass';

export interface SplineSample {
  index: number;
  s: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  /** Signed curvature rad/m (>0 = right turn, <0 = left turn) */
  curvature: number;
  hasLeftKerb: boolean;
  hasRightKerb: boolean;
  isChicaneKerb: boolean;
  leftGravel: boolean;
  rightGravel: boolean;
  leftWallDist: number;
  rightWallDist: number;
}

export interface TrackQueryResult {
  sampleIndex: number;
  /** Continuous arc-length along spline (0..totalLength) */
  s: number;
  /** Normalized progress (0..1) */
  t: number;
  /** Closest centerline point */
  centerX: number;
  centerY: number;
  centerZ: number;
  /** Forward unit tangent */
  tx: number;
  tz: number;
  /** Right unit normal */
  rx: number;
  rz: number;
  /** Signed lateral distance from centerline (+ = right, - = left) */
  lateralOffset: number;
  leftWallDist: number;
  rightWallDist: number;
  surface: TrackSurfaceType;
}

export interface ProceduralTrackData {
  group: THREE.Group;
  totalLength: number;
  halfWidth: number;
  kerbWidth: number;
  samples: SplineSample[];
  startFinish: TrackMarker;
  checkpoints: TrackMarker[]; // 6 ordered checkpoints (cp_1..cp_6 = 3 F1 sectors)
  spawns: TrackMarker[];      // 12 staggered 2x2 starting grid slots behind start/finish
  showcasePose: { position: THREE.Vector3; yaw: number };
  minimapTrack: MinimapTrackData;
  /** Fast exact closest-point lookup onto the spline (pass reusable `out` for zero GC) */
  queryPoint: (x: number, z: number, hintIndex?: number, out?: TrackQueryResult) => TrackQueryResult;
  /** Fast zero-allocation surface-only lookup for individual wheel positions */
  querySurface: (x: number, z: number, hintIndex?: number) => TrackSurfaceType;
}

const TRACK_HALF_WIDTH = 7.0; // Generous 14.0m wide GP circuit for overtaking
const KERB_WIDTH = 1.65;      // Rideable red-and-white kerbs
const SPLINE_SEGMENTS = 800;  // Silky smooth high-resolution ribbon
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Full-size ~1,580m procedural Grand Prix circuit control points (XZ plane, Y=0):
 * - Main Start/Finish Straight along X=0 heading -Z (Z = +88 to -212)
 * - Turn 1 Heavy-Braking Hairpin (~150 deg right-hander)
 * - Fast Sweeping S-Curves (Esses: Left -> Right -> Left)
 * - Slow Technical Chicane (tight Right-Left kink with sausage kerbs)
 * - Long Sweeping Double-Apex Corner (mid-speed with late apex)
 * - Fast Back Straight heading West into Final Slow Hairpin back onto Main Straight
 */
function createCircuitControlPoints(): THREE.Vector3[] {
  const pts: [number, number][] = [
    // Main Start/Finish Straight (Northbound along X = 0)
    [0, 82],
    [0, 0],     // Start/Finish line
    [0, -100],
    [0, -198],

    // Turn 1: Heavy-Braking Hairpin (~150 deg right-hander, forces hard braking to ~45 km/h)
    [8, -238],
    [36, -256],
    [64, -238],
    [74, -200],

    // Fast Sweeping S-Curves (Esses: Left -> Right -> Left)
    [96, -158],
    [146, -148],
    [200, -158],
    [242, -124],
    [266, -82],
    [314, -62],

    // Approach & Slow Technical Chicane (tight Right-Left kink with rideable sausage kerbs)
    [356, -36],
    [368, -2],
    [357, 28],  // Chicane Apex 1 (Right)
    [369, 60],  // Chicane Apex 2 (Left)
    [358, 96],

    // Long Sweeping Double-Apex Corner (mid-speed right-hander with late tightening apex)
    [342, 144],
    [308, 190],
    [256, 214],
    [198, 216],

    // Fast Back Straight (Westbound)
    [122, 222],
    [36, 224],
    [-46, 220],

    // Final Slow Hairpin leading cleanly back onto the Main Straight
    [-86, 202],
    [-94, 168],
    [-66, 142],
    [-22, 134],
    [-3, 114],
  ];

  return pts.map(([x, z]) => new THREE.Vector3(x, 0, z));
}

function buildMarkerFromSample(
  name: string,
  sample: SplineSample,
  lateralOffset = 0,
  backOffset = 0
): TrackMarker {
  const x = sample.x + sample.rx * lateralOffset - sample.tx * backOffset;
  const z = sample.z + sample.rz * lateralOffset - sample.tz * backOffset;
  const position = new THREE.Vector3(x, sample.y, z);
  const forward = new THREE.Vector3(sample.tx, 0, sample.tz).normalize();
  const right = new THREE.Vector3(sample.rx, 0, sample.rz).normalize();
  const up = WORLD_UP.clone();
  const rotMat = new THREE.Matrix4().makeBasis(right, up, forward.clone().negate());
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(rotMat);
  const yaw = Math.atan2(-forward.x, -forward.z);
  return { name, position, quaternion, forward, up, right, yaw, s: sample.s };
}

function createAsphaltTexture(): THREE.CanvasTexture {
  const w = 512;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  // Rich motorsport charcoal asphalt base
  ctx.fillStyle = '#30363f';
  ctx.fillRect(0, 0, w, h);

  // Subtle dark rubbered-in racing groove down center
  const groove = ctx.createLinearGradient(0, 0, w, 0);
  groove.addColorStop(0.0, 'rgba(18, 22, 28, 0.0)');
  groove.addColorStop(0.24, 'rgba(18, 22, 28, 0.16)');
  groove.addColorStop(0.5, 'rgba(15, 19, 24, 0.22)');
  groove.addColorStop(0.76, 'rgba(18, 22, 28, 0.16)');
  groove.addColorStop(1.0, 'rgba(18, 22, 28, 0.0)');
  ctx.fillStyle = groove;
  ctx.fillRect(0, 0, w, h);

  // Fine mineral grain speckles (deterministic LCG for crisp repeatable look)
  let seed = 1337;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < 6500; i++) {
    const px = rand() * w;
    const py = rand() * h;
    const bright = rand() > 0.5;
    ctx.fillStyle = bright ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.065)';
    ctx.fillRect(px, py, 2, 2);
  }

  // Subtle longitudinal tire track streaks
  ctx.fillStyle = 'rgba(12, 16, 22, 0.12)';
  ctx.fillRect(w * 0.34, 0, 14, h);
  ctx.fillRect(w * 0.62, 0, 14, h);

  // Crisp FIA white track-edge boundary lines
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(10, 0, 11, h);
  ctx.fillRect(w - 21, 0, 11, h);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createKerbTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  // Crisp alternating FIA red & white kerb blocks with subtle serrated ridge shading
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, 0, 128, 128);
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 128, 128, 128);

  // Subtle ridge bevel lines for tactile look
  ctx.fillStyle = 'rgba(15, 23, 42, 0.14)';
  ctx.fillRect(0, 0, 128, 6);
  ctx.fillRect(0, 128, 128, 6);
  ctx.fillRect(0, 0, 8, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createBarrierTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;

  // Crisp red & white motorsport Tecpro/Armco barrier panels
  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(0, 0, 128, 64);
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(128, 0, 128, 64);

  // Top & bottom metallic trim rail
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, 0, 256, 7);
  ctx.fillStyle = '#334155';
  ctx.fillRect(0, 56, 256, 8);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGrassTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  // Sunlit mowed motorsport park turf bands
  ctx.fillStyle = '#5f9449';
  ctx.fillRect(0, 0, 256, 256);
  ctx.fillStyle = '#689f51';
  ctx.fillRect(0, 0, 256, 64);
  ctx.fillRect(0, 128, 256, 64);

  let seed = 4201;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < 1600; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.035)' : 'rgba(20,40,15,0.05)';
    ctx.fillRect(rand() * 256, rand() * 256, 3, 3);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(95, 95);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGravelTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#c8b89a';
  ctx.fillRect(0, 0, 256, 256);

  // Subtle raked gravel ridges
  ctx.fillStyle = 'rgba(130, 112, 84, 0.16)';
  for (let y = 0; y < 256; y += 16) {
    ctx.fillRect(0, y, 256, 5);
  }

  let seed = 9901;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < 2400; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,250,240,0.22)' : 'rgba(90,74,52,0.22)';
    ctx.fillRect(rand() * 256, rand() * 256, 2.5, 2.5);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createBrakingBoardTexture(label: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 160;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 256, 160);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 10;
  ctx.strokeRect(5, 5, 246, 150);

  // Motorsport accent bottom stripe
  ctx.fillStyle = label === '50' ? '#dc2626' : label === '100' ? '#ea580c' : '#0e5fd8';
  ctx.fillRect(10, 128, 236, 22);

  ctx.fillStyle = '#0f172a';
  ctx.font = '900 84px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 128, 70);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createGantryBannerTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 192;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, 1024, 192);

  // Racing blue + red accent stripes
  ctx.fillStyle = '#0e5fd8';
  ctx.fillRect(0, 0, 1024, 24);
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, 168, 1024, 24);

  // Checkered flank blocks
  const sq = 24;
  for (let gx = 0; gx < 4; gx++) {
    for (let gy = 0; gy < 6; gy++) {
      ctx.fillStyle = (gx + gy) % 2 === 0 ? '#ffffff' : '#1e293b';
      ctx.fillRect(18 + gx * sq, 24 + gy * sq, sq, sq);
      ctx.fillRect(1024 - 18 - (gx + 1) * sq, 24 + gy * sq, sq, sq);
    }
  }

  ctx.fillStyle = '#ffffff';
  ctx.font = 'italic 900 88px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('POCKET GP', 512, 98);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createCheckeredLineTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const cols = 16;
  const rows = 4;
  const cw = 512 / cols;
  const ch = 128 / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      ctx.fillStyle = (r + c) % 2 === 0 ? '#ffffff' : '#111827';
      ctx.fillRect(c * cw, r * ch, cw, ch);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function buildProceduralGrandPrixTrack(): ProceduralTrackData {
  const controlPts = createCircuitControlPoints();
  const curve = new THREE.CatmullRomCurve3(controlPts, true, 'centripetal', 0.5);
  const totalLength = curve.getLength();
  const rawPts = curve.getSpacedPoints(SPLINE_SEGMENTS); // length = SPLINE_SEGMENTS + 1
  const N = SPLINE_SEGMENTS;
  const ds = totalLength / N;

  // 1. Build uniform arc-length SplineSamples with curvature, kerbs, gravel traps & barrier offsets
  const samples: SplineSample[] = [];
  for (let i = 0; i < N; i++) {
    const prev = rawPts[(i - 1 + N) % N];
    const curr = rawPts[i];
    const next = rawPts[(i + 1) % N];

    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const len = Math.hypot(dx, dz) || 1;
    const tx = dx / len;
    const tz = dz / len;
    // right = forward x up = (-tz, 0, tx)
    const rx = -tz;
    const rz = tx;

    samples.push({
      index: i,
      s: i * ds,
      x: curr.x,
      y: 0,
      z: curr.z,
      tx,
      tz,
      rx,
      rz,
      curvature: 0,
      hasLeftKerb: false,
      hasRightKerb: false,
      isChicaneKerb: false,
      leftGravel: false,
      rightGravel: false,
      leftWallDist: TRACK_HALF_WIDTH + 9.5,
      rightWallDist: TRACK_HALF_WIDTH + 9.5,
    });
  }

  // Compute smoothed signed curvature (>0 = right turn, <0 = left turn)
  const kSpan = 4;
  for (let i = 0; i < N; i++) {
    const a = samples[(i - kSpan + N) % N];
    const b = samples[(i + kSpan) % N];
    const crossY = a.tx * b.tz - a.tz * b.tx;
    const dot = THREE.MathUtils.clamp(a.tx * b.tx + a.tz * b.tz, -1, 1);
    const angle = Math.atan2(crossY, dot);
    samples[i].curvature = angle / (2 * kSpan * ds);
  }

  // Helper to check if a sample is in the Slow Technical Chicane (around X > 335, Z in [-10..80])
  const isInChicaneZone = (sp: SplineSample) => sp.x > 330 && sp.z > -15 && sp.z < 85;

  // Automatically place red-and-white kerbs on curve apexes & exits + gravel traps on outside hairpins!
  for (let i = 0; i < N; i++) {
    const sp = samples[i];
    const k = sp.curvature;
    const absK = Math.abs(k);
    const inChicane = isInChicaneZone(sp);

    // Inside apex kerbs whenever curvature exceeds threshold
    if (k > 0.0082) {
      sp.hasRightKerb = true;
      if (inChicane && k > 0.014) sp.isChicaneKerb = true;
    } else if (k < -0.0082) {
      sp.hasLeftKerb = true;
      if (inChicane && k < -0.014) sp.isChicaneKerb = true;
    }

    // Outside exit kerbs just downstream of medium/hard corners (where drivers drift wide on exit!)
    const prevK = samples[(i - 9 + N) % N].curvature;
    if (prevK > 0.011 && absK < 0.012) {
      sp.hasLeftKerb = true;
    } else if (prevK < -0.011 && absK < 0.012) {
      sp.hasRightKerb = true;
    }

    // Gravel traps on outside of heavy braking corners (Turn 1 Hairpin, Chicane, Double-Apex, Final Hairpin)
    const heavyTurn =
      absK > 0.0155 ||
      (sp.z < -210 && sp.x < 70) ||
      (sp.x < -45 && sp.z > 140) ||
      (sp.x > 260 && sp.z > 130);

    if (heavyTurn) {
      if (k >= 0) {
        // Right turn -> outside is LEFT
        sp.leftGravel = true;
        sp.leftWallDist = TRACK_HALF_WIDTH + 14.0;
      } else {
        // Left turn -> outside is RIGHT
        sp.rightGravel = true;
        sp.rightWallDist = TRACK_HALF_WIDTH + 14.0;
      }
    }

    // Clamp inside barrier offset strictly below curve radius so barriers never self-fold on tight apexes
    if (absK > 0.015) {
      const safeInsideWall = Math.max(TRACK_HALF_WIDTH + 3.4, Math.min(TRACK_HALF_WIDTH + 9.5, 0.78 / absK));
      if (k > 0) {
        sp.rightWallDist = Math.min(sp.rightWallDist, safeInsideWall);
      } else {
        sp.leftWallDist = Math.min(sp.leftWallDist, safeInsideWall);
      }
    }
  }

  // Smooth wall distances along the loop so barrier walls flow gracefully with zero sharp steps
  for (let pass = 0; pass < 8; pass++) {
    const nextL = new Float32Array(N);
    const nextR = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = samples[(i - 1 + N) % N];
      const c = samples[i];
      const n = samples[(i + 1) % N];
      nextL[i] = p.leftWallDist * 0.25 + c.leftWallDist * 0.5 + n.leftWallDist * 0.25;
      nextR[i] = p.rightWallDist * 0.25 + c.rightWallDist * 0.5 + n.rightWallDist * 0.25;
    }
    for (let i = 0; i < N; i++) {
      samples[i].leftWallDist = nextL[i];
      samples[i].rightWallDist = nextR[i];
    }
  }

  // Tighten pit wall slightly on the Main Straight right side (X = 0, Z in [-100..+65]) for authentic F1 pit-wall look
  for (let i = 0; i < N; i++) {
    const sp = samples[i];
    if (Math.abs(sp.x) < 12 && sp.z > -105 && sp.z < 75) {
      sp.rightWallDist = Math.min(sp.rightWallDist, TRACK_HALF_WIDTH + 6.0);
    }
  }

  // 2. Find exact Start/Finish sample closest to (0, 0) on the Main Straight
  let sfIndex = 0;
  let bestSfDist = Infinity;
  for (let i = 0; i < N; i++) {
    const sp = samples[i];
    // Heading northbound (-Z) near (0, 0)
    if (sp.tz < -0.8) {
      const d = sp.x * sp.x + sp.z * sp.z;
      if (d < bestSfDist) {
        bestSfDist = d;
        sfIndex = i;
      }
    }
  }

  // Rotate samples array so index 0 is EXACTLY at Start/Finish (s = 0)!
  const orderedSamples: SplineSample[] = [];
  for (let i = 0; i < N; i++) {
    const orig = samples[(sfIndex + i) % N];
    orderedSamples.push({
      ...orig,
      index: i,
      s: i * ds,
    });
  }

  // 3. Build O(1) Spatial Hash Grid with packed numeric keys (zero string/object GC!)
  const CELL_SIZE = 28;
  const spatialGrid = new Map<number, number[]>();
  const cellKey = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);
  for (let i = 0; i < N; i++) {
    const sp = orderedSamples[i];
    const cx = Math.floor(sp.x / CELL_SIZE);
    const cz = Math.floor(sp.z / CELL_SIZE);
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const key = cellKey(cx + ox, cz + oz);
        let bucket = spatialGrid.get(key);
        if (!bucket) {
          bucket = [];
          spatialGrid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  const classifySurface = (sp: SplineSample, lateral: number): TrackSurfaceType => {
    const absLat = Math.abs(lateral);
    // Check kerbs first (slightly overlaps asphalt white edge line by 0.35m for crisp edge-riding feel!)
    if (
      sp.hasLeftKerb &&
      lateral <= -(TRACK_HALF_WIDTH - 0.35) &&
      lateral >= -(TRACK_HALF_WIDTH + KERB_WIDTH + 0.1)
    ) {
      return sp.isChicaneKerb ? 'chicane_kerb' : 'kerb';
    }
    if (
      sp.hasRightKerb &&
      lateral >= TRACK_HALF_WIDTH - 0.35 &&
      lateral <= TRACK_HALF_WIDTH + KERB_WIDTH + 0.1
    ) {
      return sp.isChicaneKerb ? 'chicane_kerb' : 'kerb';
    }
    if (absLat <= TRACK_HALF_WIDTH) {
      return 'asphalt';
    }
    if (lateral < 0 && sp.leftGravel) return 'gravel';
    if (lateral > 0 && sp.rightGravel) return 'gravel';
    return 'grass';
  };

  const surfaceScratch: TrackQueryResult = {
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
    leftWallDist: TRACK_HALF_WIDTH + 8,
    rightWallDist: TRACK_HALF_WIDTH + 8,
    surface: 'asphalt',
  };

  const queryPoint = (
    x: number,
    z: number,
    hintIndex?: number,
    out?: TrackQueryResult
  ): TrackQueryResult => {
    let bestIdx = 0;
    let bestDistSq = Infinity;
    let bestAlpha = 0;
    let bestPx = orderedSamples[0].x;
    let bestPz = orderedSamples[0].z;

    // Fast local window check around previous frame's hint index first (zero allocations!)
    if (hintIndex !== undefined && hintIndex >= 0 && hintIndex < N) {
      for (let off = -14; off <= 14; off++) {
        const idx = (hintIndex + off + N) % N;
        const a = orderedSamples[idx];
        const b = orderedSamples[(idx + 1) % N];
        const abx = b.x - a.x;
        const abz = b.z - a.z;
        const abLenSq = abx * abx + abz * abz || 1;
        let alpha = ((x - a.x) * abx + (z - a.z) * abz) / abLenSq;
        if (alpha < 0) alpha = 0;
        else if (alpha > 1) alpha = 1;
        const px = a.x + abx * alpha;
        const pz = a.z + abz * alpha;
        const dx = x - px;
        const dz = z - pz;
        const distSq = dx * dx + dz * dz;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          bestIdx = idx;
          bestAlpha = alpha;
          bestPx = px;
          bestPz = pz;
        }
      }
    }

    // If not cleanly close (e.g. respawn or wide off-track), query spatial hash bucket (or full fallback)
    if (bestDistSq > 400) {
      const cx = Math.floor(x / CELL_SIZE);
      const cz = Math.floor(z / CELL_SIZE);
      const bucket = spatialGrid.get(cellKey(cx, cz));
      if (bucket && bucket.length > 0) {
        for (let k = 0; k < bucket.length; k++) {
          const idx = bucket[k];
          const a = orderedSamples[idx];
          const b = orderedSamples[(idx + 1) % N];
          const abx = b.x - a.x;
          const abz = b.z - a.z;
          const abLenSq = abx * abx + abz * abz || 1;
          let alpha = ((x - a.x) * abx + (z - a.z) * abz) / abLenSq;
          if (alpha < 0) alpha = 0;
          else if (alpha > 1) alpha = 1;
          const px = a.x + abx * alpha;
          const pz = a.z + abz * alpha;
          const dx = x - px;
          const dz = z - pz;
          const distSq = dx * dx + dz * dz;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestIdx = idx;
            bestAlpha = alpha;
            bestPx = px;
            bestPz = pz;
          }
        }
      } else {
        for (let idx = 0; idx < N; idx += 3) {
          const a = orderedSamples[idx];
          const b = orderedSamples[(idx + 1) % N];
          const abx = b.x - a.x;
          const abz = b.z - a.z;
          const abLenSq = abx * abx + abz * abz || 1;
          let alpha = ((x - a.x) * abx + (z - a.z) * abz) / abLenSq;
          if (alpha < 0) alpha = 0;
          else if (alpha > 1) alpha = 1;
          const px = a.x + abx * alpha;
          const pz = a.z + abz * alpha;
          const dx = x - px;
          const dz = z - pz;
          const distSq = dx * dx + dz * dz;
          if (distSq < bestDistSq) {
            bestDistSq = distSq;
            bestIdx = idx;
            bestAlpha = alpha;
            bestPx = px;
            bestPz = pz;
          }
        }
      }
    }

    const a = orderedSamples[bestIdx];
    const b = orderedSamples[(bestIdx + 1) % N];
    let tx = a.tx + (b.tx - a.tx) * bestAlpha;
    let tz = a.tz + (b.tz - a.tz) * bestAlpha;
    const tLen = Math.hypot(tx, tz) || 1;
    tx /= tLen;
    tz /= tLen;
    const rx = -tz;
    const rz = tx;

    const lateralOffset = (x - bestPx) * rx + (z - bestPz) * rz;
    const leftWallDist = a.leftWallDist + (b.leftWallDist - a.leftWallDist) * bestAlpha;
    const rightWallDist = a.rightWallDist + (b.rightWallDist - a.rightWallDist) * bestAlpha;
    const s = ((bestIdx + bestAlpha) * ds) % totalLength;
    const surface = classifySurface(bestAlpha > 0.5 ? b : a, lateralOffset);

    if (out) {
      out.sampleIndex = bestIdx;
      out.s = s;
      out.t = s / totalLength;
      out.centerX = bestPx;
      out.centerY = 0;
      out.centerZ = bestPz;
      out.tx = tx;
      out.tz = tz;
      out.rx = rx;
      out.rz = rz;
      out.lateralOffset = lateralOffset;
      out.leftWallDist = leftWallDist;
      out.rightWallDist = rightWallDist;
      out.surface = surface;
      return out;
    }

    return {
      sampleIndex: bestIdx,
      s,
      t: s / totalLength,
      centerX: bestPx,
      centerY: 0,
      centerZ: bestPz,
      tx,
      tz,
      rx,
      rz,
      lateralOffset,
      leftWallDist,
      rightWallDist,
      surface,
    };
  };

  const querySurface = (x: number, z: number, hintIndex?: number): TrackSurfaceType => {
    return queryPoint(x, z, hintIndex, surfaceScratch).surface;
  };

  // 4. Build Three.js Visual Scene Graph (lightweight, crisp, mobile 60 FPS!)
  const group = new THREE.Group();
  group.name = 'procedural_gp_circuit';

  // 4a. Expansive sunlit grass terrain + distant horizon hills
  const grassTex = createGrassTexture();
  const groundMat = new THREE.MeshLambertMaterial({ map: grassTex });
  const groundMesh = new THREE.Mesh(new THREE.PlaneGeometry(2400, 2400), groundMat);
  groundMesh.rotation.x = -Math.PI / 2;
  groundMesh.position.set(140, -0.04, 0);
  groundMesh.receiveShadow = true;
  group.add(groundMesh);

  // Distant low-poly mountain/hill horizon ring so players never see the edge of the world
  group.add(buildHorizonHills());

  // 4b. Silky-smooth 800-segment Asphalt Road Ribbon
  const asphaltTex = createAsphaltTexture();
  const roadMesh = buildAsphaltRibbon(orderedSamples, totalLength, asphaltTex);
  group.add(roadMesh);

  // 4c. Gravel Traps on outside of heavy braking zones
  const gravelTex = createGravelTexture();
  const gravelMesh = buildGravelTraps(orderedSamples, gravelTex);
  if (gravelMesh) group.add(gravelMesh);

  // 4d. Red-and-White Apex & Exit Kerbs (single merged mesh!)
  const kerbTex = createKerbTexture();
  const kerbMesh = buildKerbGeometry(orderedSamples, kerbTex);
  if (kerbMesh) group.add(kerbMesh);

  // 4e. Red-and-White Perimeter Barrier Walls (exact 1-to-1 match with collision wall offsets!)
  const barrierTex = createBarrierTexture();
  const barrierMesh = buildBarrierWalls(orderedSamples, barrierTex);
  group.add(barrierMesh);

  // 4f. Start/Finish Checkered Line, Painted Grid Boxes, Overhead Gantry, Pit Building & Grandstands
  const startFinish = buildMarkerFromSample('start_finish', orderedSamples[0]);

  // 6 evenly spaced ordered checkpoints (cp_1..cp_6 => 3 F1 sectors)
  const checkpoints: TrackMarker[] = [];
  for (let c = 1; c <= 6; c++) {
    const idx = Math.floor((c / 7) * N) % N;
    checkpoints.push(buildMarkerFromSample(`cp_${c}`, orderedSamples[idx]));
  }

  // 12 staggered 2x2 F1 Starting Grid slots behind Start/Finish facing forward along spline tangent
  const spawns: TrackMarker[] = [];
  for (let slot = 0; slot < 12; slot++) {
    const row = Math.floor(slot / 2);
    const isLeft = slot % 2 === 0;
    // Pole position starts 10m behind start line on left, P2 staggered 4m further back on right, etc.
    const distBehind = 10.5 + row * 8.5 + (isLeft ? 0 : 3.8);
    const stepsBack = Math.round(distBehind / ds);
    const sampleIdx = (N - (stepsBack % N)) % N;
    const lat = isLeft ? -2.9 : 2.9;
    spawns.push(buildMarkerFromSample(`spawn_${slot + 1}`, orderedSamples[sampleIdx], lat, 0));
  }

  group.add(buildMainStraightStructures(orderedSamples[0], spawns));

  // 4g. 150m / 100m / 50m Braking Marker Boards before Turn 1 Hairpin, Slow Chicane, and Final Hairpin
  group.add(buildBrakingBoards(orderedSamples, ds));

  // 4h. Trackside Grandstands (Main Straight, Turn 1 Hairpin, Slow Chicane)
  group.add(buildTracksideGrandstands(orderedSamples));

  // 4i. Lightweight Instanced Stylized Trees outside the barrier walls (2 draw calls total!)
  group.add(buildInstancedTrees(orderedSamples, queryPoint));

  // 5. Build Exact Minimap Track Data directly from orderedSamples (1-to-1 world projection!)
  const minimapPoints: { x: number; z: number }[] = [];
  const step = Math.max(1, Math.floor(N / 200));
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < N; i += step) {
    const sp = orderedSamples[i];
    minimapPoints.push({ x: sp.x, z: sp.z });
    if (sp.x < minX) minX = sp.x;
    if (sp.x > maxX) maxX = sp.x;
    if (sp.z < minZ) minZ = sp.z;
    if (sp.z > maxZ) maxZ = sp.z;
  }

  const minimapTrack: MinimapTrackData = {
    points: minimapPoints,
    startFinish: {
      x: startFinish.position.x,
      z: startFinish.position.z,
      nx: startFinish.right.x,
      nz: startFinish.right.z,
    },
    minX,
    maxX,
    minZ,
    maxZ,
  };

  // Showcase / Garage spot neatly on the sunlit Main Straight in front of the Pit Wall & Gantry
  const showcasePose = {
    position: new THREE.Vector3(1.4, 0.0, 22.0),
    yaw: 0,
  };

  return {
    group,
    totalLength,
    halfWidth: TRACK_HALF_WIDTH,
    kerbWidth: KERB_WIDTH,
    samples: orderedSamples,
    startFinish,
    checkpoints,
    spawns,
    showcasePose,
    minimapTrack,
    queryPoint,
    querySurface,
  };
}

function buildAsphaltRibbon(
  samples: SplineSample[],
  totalLength: number,
  tex: THREE.CanvasTexture
): THREE.Mesh {
  const N = samples.length;
  const positions = new Float32Array((N + 1) * 2 * 3);
  const normals = new Float32Array((N + 1) * 2 * 3);
  const uvs = new Float32Array((N + 1) * 2 * 2);
  const indices: number[] = [];

  const vRepeatScale = 1 / 12.0; // Repeat asphalt grain smoothly every 12m

  for (let i = 0; i <= N; i++) {
    const sp = samples[i % N];
    const s = i === N ? totalLength : sp.s;
    const vCoord = s * vRepeatScale;

    const lx = sp.x - sp.rx * TRACK_HALF_WIDTH;
    const lz = sp.z - sp.rz * TRACK_HALF_WIDTH;
    const rx = sp.x + sp.rx * TRACK_HALF_WIDTH;
    const rz = sp.z + sp.rz * TRACK_HALF_WIDTH;

    const vi = i * 2;
    positions[vi * 3] = lx;
    positions[vi * 3 + 1] = 0.0;
    positions[vi * 3 + 2] = lz;

    positions[(vi + 1) * 3] = rx;
    positions[(vi + 1) * 3 + 1] = 0.0;
    positions[(vi + 1) * 3 + 2] = rz;

    normals[vi * 3 + 1] = 1;
    normals[(vi + 1) * 3 + 1] = 1;

    uvs[vi * 2] = 0;
    uvs[vi * 2 + 1] = vCoord;
    uvs[(vi + 1) * 2] = 1;
    uvs[(vi + 1) * 2 + 1] = vCoord;

    if (i < N) {
      const a = vi;
      const b = vi + 1;
      const c = vi + 2;
      const d = vi + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.86,
    metalness: 0.04,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'gp_asphalt_road';
  mesh.receiveShadow = true;
  return mesh;
}

function buildKerbGeometry(samples: SplineSample[], tex: THREE.CanvasTexture): THREE.Mesh | null {
  const N = samples.length;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const pushSideKerbs = (side: -1 | 1) => {
    for (let i = 0; i < N; i++) {
      const a = samples[i];
      const b = samples[(i + 1) % N];
      const active = side === -1 ? a.hasLeftKerb && b.hasLeftKerb : a.hasRightKerb && b.hasRightKerb;
      if (!active) continue;

      const isSausage = a.isChicaneKerb || b.isChicaneKerb;
      const hInner = 0.015;
      const hOuter = isSausage ? 0.075 : 0.042;
      const innerOff = side * (TRACK_HALF_WIDTH - 0.12);
      const outerOff = side * (TRACK_HALF_WIDTH + KERB_WIDTH);

      const aInX = a.x + a.rx * innerOff;
      const aInZ = a.z + a.rz * innerOff;
      const aOutX = a.x + a.rx * outerOff;
      const aOutZ = a.z + a.rz * outerOff;

      const bInX = b.x + b.rx * innerOff;
      const bInZ = b.z + b.rz * innerOff;
      const bOutX = b.x + b.rx * outerOff;
      const bOutZ = b.z + b.rz * outerOff;

      const v0 = a.s / 2.2;
      const v1 = (a.s + Math.hypot(b.x - a.x, b.z - a.z)) / 2.2;

      const base = vertCount;
      // Consistent upward-facing winding for both sides
      if (side === 1) {
        positions.push(aInX, hInner, aInZ, aOutX, hOuter, aOutZ, bInX, hInner, bInZ, bOutX, hOuter, bOutZ);
      } else {
        positions.push(aOutX, hOuter, aOutZ, aInX, hInner, aInZ, bOutX, hOuter, bOutZ, bInX, hInner, bInZ);
      }
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      uvs.push(0, v0, 1, v0, 0, v1, 1, v1);
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      vertCount += 4;
    }
  };

  pushSideKerbs(-1);
  pushSideKerbs(1);

  if (vertCount === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.72,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'gp_apex_kerbs';
  mesh.receiveShadow = true;
  return mesh;
}

function buildGravelTraps(samples: SplineSample[], tex: THREE.CanvasTexture): THREE.Mesh | null {
  const N = samples.length;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const pushSideGravel = (side: -1 | 1) => {
    for (let i = 0; i < N; i++) {
      const a = samples[i];
      const b = samples[(i + 1) % N];
      const active = side === -1 ? a.leftGravel || b.leftGravel : a.rightGravel || b.rightGravel;
      if (!active) continue;

      const innerOff = side * (TRACK_HALF_WIDTH + 0.6);
      const outerOffA = side * (side === -1 ? a.leftWallDist : a.rightWallDist);
      const outerOffB = side * (side === -1 ? b.leftWallDist : b.rightWallDist);

      const aInX = a.x + a.rx * innerOff;
      const aInZ = a.z + a.rz * innerOff;
      const aOutX = a.x + a.rx * outerOffA;
      const aOutZ = a.z + a.rz * outerOffA;

      const bInX = b.x + b.rx * innerOff;
      const bInZ = b.z + b.rz * innerOff;
      const bOutX = b.x + b.rx * outerOffB;
      const bOutZ = b.z + b.rz * outerOffB;

      const v0 = a.s / 6.0;
      const v1 = (a.s + Math.hypot(b.x - a.x, b.z - a.z)) / 6.0;
      const base = vertCount;

      if (side === 1) {
        positions.push(aInX, -0.015, aInZ, aOutX, -0.015, aOutZ, bInX, -0.015, bInZ, bOutX, -0.015, bOutZ);
      } else {
        positions.push(aOutX, -0.015, aOutZ, aInX, -0.015, aInZ, bOutX, -0.015, bOutZ, bInX, -0.015, bInZ);
      }
      normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
      uvs.push(0, v0, 2, v0, 0, v1, 2, v1);
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      vertCount += 4;
    }
  };

  pushSideGravel(-1);
  pushSideGravel(1);
  if (vertCount === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();

  const mat = new THREE.MeshLambertMaterial({ map: tex, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'gp_gravel_traps';
  mesh.receiveShadow = true;
  return mesh;
}

function buildBarrierWalls(samples: SplineSample[], tex: THREE.CanvasTexture): THREE.Mesh {
  const N = samples.length;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertCount = 0;

  const wallH = 1.15;
  const step = 2; // Every 2nd sample (~4m) for sleek low-poly curved barriers

  const buildSide = (side: -1 | 1) => {
    let accumLen = 0;
    for (let i = 0; i < N; i += step) {
      const a = samples[i];
      const b = samples[(i + step) % N];
      const offA = side * (side === -1 ? a.leftWallDist : a.rightWallDist);
      const offB = side * (side === -1 ? b.leftWallDist : b.rightWallDist);

      const ax = a.x + a.rx * offA;
      const az = a.z + a.rz * offA;
      const bx = b.x + b.rx * offB;
      const bz = b.z + b.rz * offB;

      const segLen = Math.hypot(bx - ax, bz - az);
      const u0 = accumLen / 6.5;
      const u1 = (accumLen + segLen) / 6.5;
      accumLen += segLen;

      // Inward-facing normal
      const nx = -a.rx * side;
      const nz = -a.rz * side;

      const base = vertCount;
      positions.push(ax, 0, az, ax, wallH, az, bx, 0, bz, bx, wallH, bz);
      normals.push(nx, 0, nz, nx, 0, nz, nx, 0, nz, nx, 0, nz);
      uvs.push(u0, 0, u0, 1, u1, 0, u1, 1);

      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
      vertCount += 4;
    }
  };

  buildSide(-1);
  buildSide(1);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeBoundingSphere();

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.65,
    metalness: 0.12,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'gp_barrier_walls';
  return mesh;
}

function buildMainStraightStructures(sfSample: SplineSample, spawns: TrackMarker[]): THREE.Group {
  const grp = new THREE.Group();
  grp.name = 'gp_main_structures';

  // 1. Checkered Start/Finish Line flush on road
  const sfLineMat = new THREE.MeshBasicMaterial({
    map: createCheckeredLineTexture(),
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const sfLine = new THREE.Mesh(new THREE.PlaneGeometry(TRACK_HALF_WIDTH * 2 - 0.5, 2.6), sfLineMat);
  sfLine.rotation.x = -Math.PI / 2;
  sfLine.position.set(sfSample.x, 0.012, sfSample.z);
  grp.add(sfLine);

  // 2. Painted F1 Starting Grid Boxes (12 staggered U-brackets)
  const paintMat = new THREE.MeshBasicMaterial({
    color: 0xf8fafc,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const frontBarGeo = new THREE.PlaneGeometry(2.3, 0.22);
  const sideBarGeo = new THREE.PlaneGeometry(0.18, 2.4);
  for (const sp of spawns) {
    const box = new THREE.Group();
    box.position.set(sp.position.x, 0.012, sp.position.z);
    box.quaternion.copy(sp.quaternion);

    const frontBar = new THREE.Mesh(frontBarGeo, paintMat);
    frontBar.rotation.x = -Math.PI / 2;
    frontBar.position.set(0, 0, -1.35);
    box.add(frontBar);

    const leftBar = new THREE.Mesh(sideBarGeo, paintMat);
    leftBar.rotation.x = -Math.PI / 2;
    leftBar.position.set(-1.12, 0, -0.2);
    box.add(leftBar);

    const rightBar = new THREE.Mesh(sideBarGeo, paintMat);
    rightBar.rotation.x = -Math.PI / 2;
    rightBar.position.set(1.12, 0, -0.2);
    box.add(rightBar);

    grp.add(box);
  }

  // 3. Overhead Start/Finish Gantry Arch spanning the 14m Main Straight
  const pillarMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.45, metalness: 0.4 });
  const darkMetal = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5, metalness: 0.5 });
  const bannerMat = new THREE.MeshStandardMaterial({ map: createGantryBannerTexture(), roughness: 0.4 });

  const gantry = new THREE.Group();
  gantry.position.set(sfSample.x, 0, sfSample.z);

  const pillarGeo = new THREE.BoxGeometry(0.9, 7.6, 1.1);
  const leftPillar = new THREE.Mesh(pillarGeo, pillarMat);
  leftPillar.position.set(-(TRACK_HALF_WIDTH + 2.2), 3.8, 0);
  leftPillar.castShadow = true;
  gantry.add(leftPillar);

  const rightPillar = new THREE.Mesh(pillarGeo, pillarMat);
  rightPillar.position.set(TRACK_HALF_WIDTH + 2.2, 3.8, 0);
  rightPillar.castShadow = true;
  gantry.add(rightPillar);

  const spanWidth = (TRACK_HALF_WIDTH + 2.6) * 2;
  const beam = new THREE.Mesh(new THREE.BoxGeometry(spanWidth, 2.3, 1.3), darkMetal);
  beam.position.set(0, 7.1, 0);
  beam.castShadow = true;
  gantry.add(beam);

  const bannerFront = new THREE.Mesh(new THREE.PlaneGeometry(spanWidth - 0.6, 2.1), bannerMat);
  bannerFront.position.set(0, 7.1, 0.68);
  gantry.add(bannerFront);

  const bannerBack = new THREE.Mesh(new THREE.PlaneGeometry(spanWidth - 0.6, 2.1), bannerMat);
  bannerBack.rotation.y = Math.PI;
  bannerBack.position.set(0, 7.1, -0.68);
  gantry.add(bannerBack);

  // Overhead F1 Starting Lights pod (5 dark lamp housings)
  const pod = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.65, 0.45), darkMetal);
  pod.position.set(0, 5.55, 0.35);
  gantry.add(pod);
  const lampMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
  for (let l = -2; l <= 2; l++) {
    const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.12, 10), lampMat);
    lamp.rotation.x = Math.PI / 2;
    lamp.position.set(l * 1.0, 5.55, 0.58);
    gantry.add(lamp);
  }
  grp.add(gantry);

  // 4. Pit Lane Apron & Pit Garage Complex on right side of Main Straight (+X = 14..32)
  const pitApron = new THREE.Mesh(
    new THREE.PlaneGeometry(18, 130),
    new THREE.MeshLambertMaterial({ color: 0x475569 })
  );
  pitApron.rotation.x = -Math.PI / 2;
  pitApron.position.set(22, -0.008, -10);
  pitApron.receiveShadow = true;
  grp.add(pitApron);

  const pitWall = new THREE.Mesh(
    new THREE.BoxGeometry(0.65, 1.25, 128),
    new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.7 })
  );
  pitWall.position.set(13.2, 0.62, -10);
  grp.add(pitWall);

  // Pit Garage Building with crisp racing-blue roof fascia and 6 garage bays
  const garageBody = new THREE.Mesh(
    new THREE.BoxGeometry(11, 5.8, 92),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.6 })
  );
  garageBody.position.set(28.5, 2.9, -12);
  garageBody.castShadow = true;
  grp.add(garageBody);

  const roofTrim = new THREE.Mesh(
    new THREE.BoxGeometry(12.2, 0.9, 93.5),
    new THREE.MeshStandardMaterial({ color: 0x0e5fd8, roughness: 0.45 })
  );
  roofTrim.position.set(28.2, 6.1, -12);
  grp.add(roofTrim);

  const bayMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  for (let b = 0; b < 6; b++) {
    const bay = new THREE.Mesh(new THREE.PlaneGeometry(8.5, 3.6), bayMat);
    bay.rotation.y = -Math.PI / 2;
    bay.position.set(22.95, 1.85, -48 + b * 14.5);
    grp.add(bay);
  }

  return grp;
}

function buildBrakingBoards(samples: SplineSample[], ds: number): THREE.Group {
  const grp = new THREE.Group();
  grp.name = 'gp_braking_boards';
  const N = samples.length;

  const tex150 = createBrakingBoardTexture('150');
  const tex100 = createBrakingBoardTexture('100');
  const tex50 = createBrakingBoardTexture('50');
  const postMat = new THREE.MeshLambertMaterial({ color: 0x334155 });
  const backMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const boardGeo = new THREE.BoxGeometry(2.1, 1.35, 0.12);
  const postGeo = new THREE.CylinderGeometry(0.06, 0.06, 1.5, 6);

  // Find spline sample indices for the 3 heavy-braking zones:
  // 1. Turn 1 Heavy-Braking Hairpin turn-in (~(0, -210))
  // 2. Slow Technical Chicane entry (~(365, -14))
  // 3. Final Slow Hairpin entry (~(-65, 210))
  const findNearestIdx = (tx: number, tz: number) => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < N; i++) {
      const d = (samples[i].x - tx) ** 2 + (samples[i].z - tz) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  const zones: { turnInIdx: number; side: -1 | 1 }[] = [
    { turnInIdx: findNearestIdx(0, -212), side: -1 },   // Turn 1: boards on left (outside of right hairpin)
    { turnInIdx: findNearestIdx(366, -12), side: -1 },  // Chicane: boards on outside-left
    { turnInIdx: findNearestIdx(-66, 210), side: -1 },  // Final Hairpin: boards on outside-left
  ];

  const markers: { dist: number; tex: THREE.CanvasTexture }[] = [
    { dist: 150, tex: tex150 },
    { dist: 100, tex: tex100 },
    { dist: 50, tex: tex50 },
  ];

  for (const z of zones) {
    for (const m of markers) {
      const stepsBack = Math.round(m.dist / ds);
      const idx = (z.turnInIdx - stepsBack + N) % N;
      const sp = samples[idx];

      const offset = z.side * (TRACK_HALF_WIDTH + 3.2);
      const bx = sp.x + sp.rx * offset;
      const bz = sp.z + sp.rz * offset;

      const boardGrp = new THREE.Group();
      boardGrp.position.set(bx, 0, bz);
      // Face oncoming drivers (-tangent)
      boardGrp.rotation.y = Math.atan2(-sp.tx, -sp.tz);

      const frontMat = new THREE.MeshBasicMaterial({ map: m.tex });
      const materials = [backMat, backMat, backMat, backMat, frontMat, backMat];
      const panel = new THREE.Mesh(boardGeo, materials);
      panel.position.y = 1.45;
      boardGrp.add(panel);

      const postL = new THREE.Mesh(postGeo, postMat);
      postL.position.set(-0.65, 0.75, 0);
      boardGrp.add(postL);

      const postR = new THREE.Mesh(postGeo, postMat);
      postR.position.set(0.65, 0.75, 0);
      boardGrp.add(postR);

      grp.add(boardGrp);
    }
  }

  return grp;
}

function buildTracksideGrandstands(samples: SplineSample[]): THREE.Group {
  const grp = new THREE.Group();
  grp.name = 'gp_grandstands';

  const concreteMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.75 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.55 });
  const seatColors = [0x0e5fd8, 0xdc2626, 0x059669, 0xf59e0b];

  const makeStand = (x: number, z: number, yawRad: number, length: number, accentIdx: number) => {
    const stand = new THREE.Group();
    stand.position.set(x, 0, z);
    stand.rotation.y = yawRad;

    const base = new THREE.Mesh(new THREE.BoxGeometry(length, 2.2, 8.5), concreteMat);
    base.position.set(0, 1.1, 0);
    stand.add(base);

    const tierMat = new THREE.MeshLambertMaterial({ color: seatColors[accentIdx % seatColors.length] });
    for (let t = 0; t < 4; t++) {
      const tier = new THREE.Mesh(new THREE.BoxGeometry(length - 1.2, 0.9, 1.7), tierMat);
      tier.position.set(0, 2.5 + t * 0.95, -2.5 + t * 1.75);
      stand.add(tier);
    }

    const roof = new THREE.Mesh(new THREE.BoxGeometry(length + 1.5, 0.4, 9.6), roofMat);
    roof.position.set(0, 7.4, 0.4);
    roof.rotation.x = 0.08;
    stand.add(roof);

    return stand;
  };

  // Main Straight Grandstand (left side facing start/finish & pits)
  grp.add(makeStand(-26, -15, Math.PI / 2, 62, 0));
  grp.add(makeStand(-26, -92, Math.PI / 2, 48, 1));
  // Turn 1 Hairpin Grandstand (outside north apex)
  grp.add(makeStand(24, -278, 0, 44, 2));
  // Slow Technical Chicane Grandstand (outside east)
  grp.add(makeStand(396, 26, -Math.PI / 2, 46, 3));
  // Final Hairpin Grandstand (south-west)
  grp.add(makeStand(-118, 178, Math.PI / 2.2, 42, 0));

  // Keep reference to samples used cleanly if needed later
  void samples;
  return grp;
}

function buildHorizonHills(): THREE.Mesh {
  const segs = 48;
  const innerR = 540;
  const outerR = 960;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const cLow = new THREE.Color('#5c8d4c');
  const cMid = new THREE.Color('#4a7c59');
  const cHigh = new THREE.Color('#6f9687');
  const tmpCol = new THREE.Color();

  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const peakH = 26 + Math.sin(a * 5) * 14 + Math.cos(a * 9 + 1.2) * 9 + Math.sin(a * 3) * 10;

    // Inner base on valley edge
    positions.push(140 + ca * innerR, -0.5, sa * innerR);
    colors.push(cLow.r, cLow.g, cLow.b);

    // Ridge crest
    const midR = (innerR + outerR) * 0.52;
    positions.push(140 + ca * midR, Math.max(12, peakH), sa * midR);
    tmpCol.copy(cMid).lerp(cHigh, THREE.MathUtils.clamp((peakH - 15) / 40, 0, 1));
    colors.push(tmpCol.r, tmpCol.g, tmpCol.b);

    // Outer base
    positions.push(140 + ca * outerR, -2, sa * outerR);
    colors.push(cLow.r, cLow.g, cLow.b);

    if (i < segs) {
      const b = i * 3;
      const n = (i + 1) * 3;
      indices.push(b, n, b + 1, b + 1, n, n + 1);
      indices.push(b + 1, n + 1, b + 2, b + 2, n + 1, n + 2);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'gp_horizon_hills';
  return mesh;
}

function buildInstancedTrees(
  samples: SplineSample[],
  queryPoint: (x: number, z: number) => TrackQueryResult
): THREE.Group {
  const grp = new THREE.Group();
  grp.name = 'gp_trees';

  // Deterministic pseudo-random tree scatter around circuit perimeter & infield (strictly outside barriers!)
  let seed = 7717;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const placements: { x: number; z: number; scale: number }[] = [];
  const N = samples.length;

  // Scatter along both sides of circuit outside barriers + scenic infield clusters
  for (let i = 0; i < N; i += 6) {
    const sp = samples[i];
    for (const side of [-1, 1] as const) {
      if (rand() > 0.56) continue;
      const wallD = side === -1 ? sp.leftWallDist : sp.rightWallDist;
      const dist = wallD + 9 + rand() * 34;
      const tx = sp.x + sp.rx * side * dist + (rand() - 0.5) * 6;
      const tz = sp.z + sp.rz * side * dist + (rand() - 0.5) * 6;

      // Avoid pit building & main grandstand corridor
      if (tx > -42 && tx < 46 && tz > -120 && tz < 65) continue;

      // Verify candidate tree is safely outside ALL segments of the track!
      const q = queryPoint(tx, tz);
      const minClearance = Math.max(q.leftWallDist, q.rightWallDist) + 6.0;
      if (Math.abs(q.lateralOffset) < minClearance) continue;

      placements.push({ x: tx, z: tz, scale: 0.78 + rand() * 0.65 });
      if (placements.length >= 165) break;
    }
    if (placements.length >= 165) break;
  }

  const count = placements.length;
  const trunkGeo = new THREE.CylinderGeometry(0.28, 0.42, 2.6, 6);
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x6b4c35 });
  const crownGeo = new THREE.ConeGeometry(2.3, 6.2, 7);
  const crownMat = new THREE.MeshLambertMaterial({ color: 0x2f6f3e });

  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
  const crowns = new THREE.InstancedMesh(crownGeo, crownMat, count);

  const mat4 = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scl = new THREE.Vector3();
  const col = new THREE.Color();

  for (let i = 0; i < count; i++) {
    const p = placements[i];
    scl.set(p.scale, p.scale, p.scale);
    quat.setFromAxisAngle(WORLD_UP, rand() * Math.PI * 2);

    pos.set(p.x, 1.3 * p.scale, p.z);
    mat4.compose(pos, quat, scl);
    trunks.setMatrixAt(i, mat4);

    pos.set(p.x, 5.1 * p.scale, p.z);
    mat4.compose(pos, quat, scl);
    crowns.setMatrixAt(i, mat4);

    // Subtle natural foliage shade variation
    col.setHSL(0.35 + (rand() - 0.5) * 0.05, 0.42, 0.28 + rand() * 0.11);
    crowns.setColorAt(i, col);
  }
  trunks.instanceMatrix.needsUpdate = true;
  crowns.instanceMatrix.needsUpdate = true;
  if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;

  grp.add(trunks);
  grp.add(crowns);
  return grp;
}
