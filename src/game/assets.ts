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

export interface LoadedGameAssets {
  kartTemplate: THREE.Group;
  trackVisual: THREE.Group;
  roadCollider: THREE.Mesh;
  wallCollider: THREE.Mesh;
  kerbZones: THREE.Mesh | null;
  /** All visual red-and-white corner kerbs across the circuit (for rumble, shake & haptics) */
  allKerbsMesh: THREE.Mesh | null;
  roadNormalMatrix: THREE.Matrix3;
  wallNormalMatrix: THREE.Matrix3;
  startFinish: TrackMarker;
  checkpoints: TrackMarker[]; // Ordered: [cp_1, cp_2, cp_3, cp_4, cp_5, cp_6]
  spawns: TrackMarker[];      // Ordered: [spawn_1 .. spawn_12]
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

  // Configure crisp mobile-friendly shadows on visual track and locate red-and-white kerb mesh
  let allKerbsMesh: THREE.Mesh | null = null;
  trackVisual.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const mesh = child as THREE.Mesh;
      const name = mesh.name.toLowerCase();
      mesh.receiveShadow = true;
      mesh.castShadow =
        name.includes('main_structures') ||
        name.includes('grandstands') ||
        name.includes('tree') ||
        name.includes('floodlight') ||
        name.includes('tent') ||
        name.includes('truck');

      // Detect red-and-white kerb mesh by name or material name (Kerb_Red)
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const hasKerbMat = mats.some((m) => m && /kerb|curb/i.test(m.name));
      if (!allKerbsMesh && (name.includes('kerb') || name.includes('curb') || hasKerbMat)) {
        allKerbsMesh = mesh;
        mesh.geometry.computeBoundingBox();
        mesh.geometry.computeBoundingSphere();
      }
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

  return {
    kartTemplate,
    trackVisual,
    roadCollider,
    wallCollider,
    kerbZones,
    allKerbsMesh,
    roadNormalMatrix,
    wallNormalMatrix,
    startFinish,
    checkpoints,
    spawns,
  };
}
