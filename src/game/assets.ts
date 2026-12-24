import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import {
  buildProceduralGrandPrixTrack,
  type MinimapTrackData,
  type ProceduralTrackData,
  type TrackMarker,
} from '../track/proceduralTrack';

export type { MinimapTrackData, ProceduralTrackData, TrackMarker };

export interface LoadedGameAssets {
  kartTemplate: THREE.Group;
  track: ProceduralTrackData;
  trackVisual: THREE.Group;
  startFinish: TrackMarker;
  checkpoints: TrackMarker[]; // Ordered: [cp_1..cp_6] (3 F1 sectors)
  spawns: TrackMarker[];      // Ordered: [spawn_1..spawn_12] staggered 2x2
  minimapTrack: MinimapTrackData;
}

export async function loadAllAssets(
  onProgress?: (pct: number, label: string) => void
): Promise<LoadedGameAssets> {
  const dracoLoader = new DRACOLoader();
  dracoLoader.setDecoderPath('./draco/');
  dracoLoader.preload();

  const gltfLoader = new GLTFLoader();
  gltfLoader.setDRACOLoader(dracoLoader);

  onProgress?.(12, 'Loading Open-Wheel Kart...');

  const kartTemplate = await new Promise<THREE.Group>((resolve, reject) => {
    gltfLoader.load(
      './models/kart.glb',
      (gltf) => {
        onProgress?.(72, 'Building Grand Prix Circuit...');
        resolve(gltf.scene);
      },
      (evt) => {
        if (evt.total > 0) {
          const pct = 12 + Math.round(Math.min(0.98, evt.loaded / evt.total) * 58);
          onProgress?.(pct, 'Loading Open-Wheel Kart...');
        }
      },
      (err) => reject(err)
    );
  });

  dracoLoader.dispose();

  const track = buildProceduralGrandPrixTrack();
  onProgress?.(100, 'Grand Prix Circuit Ready');

  return {
    kartTemplate,
    track,
    trackVisual: track.group,
    startFinish: track.startFinish,
    checkpoints: track.checkpoints,
    spawns: track.spawns,
    minimapTrack: track.minimapTrack,
  };
}
