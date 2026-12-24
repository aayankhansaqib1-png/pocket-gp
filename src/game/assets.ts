import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';

/**
 * Scales the circuit 1.75x horizontally and 1.2x vertically while keeping kart.glb at 1:1 scale.
 * Turns the 960m / 12m-wide circuit into a sweeping ~1.68km / 21m-wide Pocket GP circuit!
 */
export const TRACK_SCALE = { x: 1.75, y: 1.2, z: 1.75 } as const;

export interface TrackMarker {
  name: string;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  forward: THREE.Vector3;
  up: THREE.Vector3;
  right: THREE.Vector3;
  yaw: number;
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

export interface LoadedGameAssets {
  kartTemplate: THREE.Group;
  trackVisual: THREE.Group;
  roadCollider: THREE.Mesh;
  wallCollider: THREE.Mesh;
  kerbZones: THREE.Mesh | null;
  /** All red-and-white kerb meshes extracted from track_visual.glb (both red & white primitives) */
  kerbMeshes: THREE.Mesh[];
  /** Visual track road/kerb meshes for raised-lip height-step comparison against road_collider */
  visualSurfaceMeshes: THREE.Mesh[];
  roadNormalMatrix: THREE.Matrix3;
  wallNormalMatrix: THREE.Matrix3;
  startFinish: TrackMarker;
  checkpoints: TrackMarker[]; // Ordered: [cp_1, cp_2, cp_3, cp_4, cp_5, cp_6]
  spawns: TrackMarker[];      // Ordered: [spawn_1 .. spawn_12]
  minimapTrack: MinimapTrackData;
}

function extractScaledMarker(obj: THREE.Object3D): TrackMarker {
  obj.updateWorldMatrix(true, false);
  const position = new THREE.Vector3();
  const rawQuat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  obj.matrixWorld.decompose(position, rawQuat, scale);

  // Build clean orthonormal basis from the marker's scaled world orientation (-Z = forward, +Y = up, +X = right)
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(rawQuat).normalize();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const right = new THREE.Vector3().crossVectors(forward, worldUp);
  if (right.lengthSq() < 1e-5) {
    right.set(1, 0, 0);
  } else {
    right.normalize();
  }
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();

  // Reconstruct pure rotation quaternion (immune to non-uniform parent scale)
  const rotMat = new THREE.Matrix4().makeBasis(right, up, forward.clone().negate());
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(rotMat);
  const yaw = Math.atan2(-forward.x, -forward.z);

  return {
    name: obj.name,
    position,
    quaternion,
    forward,
    up,
    right,
    yaw,
  };
}

export async function loadAllAssets(
  onProgress?: (pct: number, label: string) => void
): Promise<LoadedGameAssets> {
  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('./draco/');
  dracoLoader.preload();

  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);

  const progressMap = { kart: 0, track: 0, collider: 0 };
  const emitProgress = (label: string) => {
    const avg = (progressMap.kart + progressMap.track + progressMap.collider) / 3;
    onProgress?.(Math.round(avg * 100), label);
  };

  const loadOne = (url: string, key: keyof typeof progressMap, label: string) =>
    new Promise<THREE.Group>((resolve, reject) => {
      gltfLoader.load(
        url,
        (gltf) => {
          progressMap[key] = 1;
          emitProgress(label);
          resolve(gltf.scene);
        },
        (evt) => {
          if (evt.total > 0) {
            progressMap[key] = Math.min(0.98, evt.loaded / evt.total);
            emitProgress(label);
          }
        },
        (err) => reject(err)
      );
    });

  emitProgress('Loading Pocket GP 3D assets...');

  const [kartTemplate, trackVisual, colliderScene] = await Promise.all([
    loadOne('./models/kart.glb', 'kart', 'Loaded Open-Wheel Kart'),
    loadOne('./models/track_visual.glb', 'track', 'Loaded 6-Sector Circuit'),
    loadOne('./models/track_collider.glb', 'collider', 'Loaded Track Colliders'),
  ]);

  dracoLoader.dispose();

  // Scale visual track and collider scene by TRACK_SCALE (keeping kartTemplate at 1:1 scale!)
  trackVisual.scale.set(TRACK_SCALE.x, TRACK_SCALE.y, TRACK_SCALE.z);
  trackVisual.updateMatrixWorld(true);

  colliderScene.scale.set(TRACK_SCALE.x, TRACK_SCALE.y, TRACK_SCALE.z);
  colliderScene.updateMatrixWorld(true);

  // Configure crisp mobile-friendly shadows and collect ALL red-and-white kerb meshes from track_visual.glb
  const kerbMeshes: THREE.Mesh[] = [];
  const visualSurfaceMeshes: THREE.Mesh[] = [];
  const tmpBox = new THREE.Box3();
  const tmpSize = new THREE.Vector3();

  trackVisual.traverse((child) => {
    if (!(child as THREE.Mesh).isMesh) return;
    const mesh = child as THREE.Mesh;
    const name = mesh.name.toLowerCase();
    const parentName = (mesh.parent?.name ?? '').toLowerCase();

    mesh.receiveShadow = true;
    mesh.castShadow =
      name.includes('main_structures') ||
      name.includes('grandstands') ||
      name.includes('tree') ||
      name.includes('floodlight') ||
      name.includes('tent') ||
      name.includes('truck');

    mesh.geometry.computeBoundingBox();
    mesh.geometry.computeBoundingSphere();

    // Exclude tall structures/walls/grandstands/trees/terrain from ground-level kerb detection
    const isExcludedStructure =
      name.includes('barrier') ||
      parentName.includes('barrier') ||
      name.includes('grandstand') ||
      parentName.includes('grandstand') ||
      name.includes('sign') ||
      name.includes('main_structures') ||
      parentName.includes('main_structures') ||
      name.includes('tree') ||
      name.includes('floodlight') ||
      name.includes('tent') ||
      name.includes('truck') ||
      name.includes('terrain');

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const nameMatchesKerb =
      /kerb|curb|rumble|stripe/i.test(name) ||
      /kerb|curb|rumble|stripe/i.test(parentName) ||
      mats.some((m) => m && /kerb|curb|rumble|stripe/i.test(m.name));

    let colorMatchesKerb = false;
    if (!isExcludedStructure && !nameMatchesKerb) {
      tmpBox.setFromObject(mesh);
      tmpBox.getSize(tmpSize);
      // Ground-level track piece (including Turn 6 +7.2m crest elevation, excluding tall vertical walls/buildings)
      const isGroundLevel = tmpBox.min.y > -2.5 && tmpBox.max.y < 10.5 && tmpSize.y < 8.5;
      if (isGroundLevel) {
        // Check material red / bright white colors
        for (const m of mats) {
          const std = m as THREE.MeshStandardMaterial | undefined;
          if (std && std.color) {
            const { r, g, b } = std.color;
            const isRed = r > 0.5 && g < 0.35 && b < 0.35;
            const isBrightWhite = r > 0.8 && g > 0.8 && b > 0.8 && !name.includes('road');
            if (isRed || isBrightWhite) {
              colorMatchesKerb = true;
              break;
            }
          }
        }
        // Check vertex colors for red/white stripes
        const colorAttr = mesh.geometry.getAttribute('color');
        if (!colorMatchesKerb && colorAttr && colorAttr.count > 0) {
          let sawRed = false;
          let sawWhite = false;
          const step = Math.max(1, Math.floor(colorAttr.count / 120));
          for (let i = 0; i < colorAttr.count; i += step) {
            const r = colorAttr.getX(i);
            const g = colorAttr.getY(i);
            const b = colorAttr.getZ(i);
            if (r > 0.5 && g < 0.35 && b < 0.35) sawRed = true;
            if (r > 0.8 && g > 0.8 && b > 0.8) sawWhite = true;
            if (sawRed && sawWhite) {
              colorMatchesKerb = true;
              break;
            }
          }
        }
      }
    }

    if (nameMatchesKerb || colorMatchesKerb) {
      // Ensure DoubleSide raycasting never misses thin kerb tops
      for (const m of mats) {
        if (m) m.side = THREE.DoubleSide;
      }
      kerbMeshes.push(mesh);
      visualSurfaceMeshes.push(mesh);
    } else if (name.includes('track_road') || parentName.includes('track_road')) {
      visualSurfaceMeshes.push(mesh);
    }
  });

  // Extract colliders & scaled markers AFTER updateMatrixWorld(true)
  let roadCollider: THREE.Mesh | null = null;
  let wallCollider: THREE.Mesh | null = null;
  let kerbZones: THREE.Mesh | null = null;
  let startFinish: TrackMarker | null = null;
  const cpMap = new Map<number, TrackMarker>();
  const spawnMap = new Map<number, TrackMarker>();

  colliderScene.traverse((obj) => {
    if (obj.name === 'road_collider' && (obj as THREE.Mesh).isMesh) {
      roadCollider = obj as THREE.Mesh;
    } else if (obj.name === 'wall_collider' && (obj as THREE.Mesh).isMesh) {
      wallCollider = obj as THREE.Mesh;
    } else if (obj.name === 'kerb_zones' && (obj as THREE.Mesh).isMesh) {
      kerbZones = obj as THREE.Mesh;
    } else if (obj.name === 'start_finish') {
      startFinish = extractScaledMarker(obj);
    } else if (obj.name.startsWith('cp_')) {
      const n = parseInt(obj.name.slice(3), 10);
      if (!Number.isNaN(n)) cpMap.set(n, extractScaledMarker(obj));
    } else if (obj.name.startsWith('spawn_')) {
      const n = parseInt(obj.name.slice(6), 10);
      if (!Number.isNaN(n)) spawnMap.set(n, extractScaledMarker(obj));
    }
  });

  if (!roadCollider || !wallCollider || !startFinish) {
    throw new Error('track_collider.glb is missing required collider meshes or start_finish marker.');
  }

  const setupColliderMesh = (mesh: THREE.Mesh) => {
    mesh.material = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, visible: false });
    mesh.updateMatrixWorld(true);
    mesh.geometry.computeBoundingBox();
    mesh.geometry.computeBoundingSphere();
  };
  setupColliderMesh(roadCollider);
  setupColliderMesh(wallCollider);
  if (kerbZones) setupColliderMesh(kerbZones);

  // Precompute inverse-transpose normal matrices for exact slope/wall normals under non-uniform TRACK_SCALE!
  const roadNormalMatrix = new THREE.Matrix3().getNormalMatrix((roadCollider as THREE.Mesh).matrixWorld);
  const wallNormalMatrix = new THREE.Matrix3().getNormalMatrix((wallCollider as THREE.Mesh).matrixWorld);

  const checkpoints = Array.from(cpMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map((e) => e[1]);

  const spawns = Array.from(spawnMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map((e) => e[1]);

  // Auto-sample ordered closed-loop circuit centerline directly from road_collider for the 2D Track Minimap
  const minimapTrack = extractMinimapCenterline(roadCollider as THREE.Mesh, startFinish, checkpoints);

  return {
    kartTemplate,
    trackVisual,
    roadCollider,
    wallCollider,
    kerbZones,
    kerbMeshes,
    visualSurfaceMeshes,
    roadNormalMatrix,
    wallNormalMatrix,
    startFinish,
    checkpoints,
    spawns,
    minimapTrack,
  };
}

function extractMinimapCenterline(
  roadCollider: THREE.Mesh,
  startFinish: TrackMarker,
  checkpoints: TrackMarker[]
): MinimapTrackData {
  const posAttr = roadCollider.geometry.getAttribute('position');
  const points: { x: number; z: number }[] = [];
  const tmp = new THREE.Vector3();

  // road_collider is built as sequential 4-vertex cross-section rings around the closed loop;
  // check if vertex count is divisible by 4 and forms a clean continuous loop, else fall back to spline.
  if (posAttr && posAttr.count >= 40 && posAttr.count % 4 === 0) {
    const rings = posAttr.count / 4;
    const step = Math.max(1, Math.floor(rings / 140));
    for (let r = 0; r < rings; r += step) {
      let sx = 0;
      let sz = 0;
      for (let k = 0; k < 4; k++) {
        tmp.fromBufferAttribute(posAttr, r * 4 + k).applyMatrix4(roadCollider.matrixWorld);
        sx += tmp.x;
        sz += tmp.z;
      }
      points.push({ x: sx * 0.25, z: sz * 0.25 });
    }
    // Sanity check continuity: reject if average jump is huge (e.g. if Draco reordered verts)
    let badJumps = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (Math.hypot(b.x - a.x, b.z - a.z) > 45) badJumps++;
    }
    if (badJumps > 3) {
      points.length = 0;
    }
  }

  // Fallback: smooth Catmull-Rom curve through ordered start_finish + cp_1..cp_6
  if (points.length < 20) {
    const ctrl = [startFinish, ...checkpoints].map((m) => m.position.clone());
    const curve = new THREE.CatmullRomCurve3(ctrl, true, 'centripetal');
    const sampled = curve.getPoints(120);
    for (const p of sampled) {
      points.push({ x: p.x, z: p.z });
    }
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }

  return {
    points,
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
}
