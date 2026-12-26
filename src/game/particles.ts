import * as THREE from 'three';

interface Particle {
  active: boolean;
  age: number;
  life: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  scale0: number;
  scale1: number;
  isSpark: boolean;
}

/**
 * Single-draw-call InstancedMesh particle pool for drift smoke puffs and
 * Turn 3-4 low-ride-height bottom-out sparks. Built for 60 FPS mobile.
 */
export class ParticlePool {
  public readonly mesh: THREE.InstancedMesh;
  private readonly particles: Particle[] = [];
  private cursor = 0;
  private readonly maxCount = 72;

  private readonly dummy = new THREE.Object3D();
  private readonly dustColor = new THREE.Color('#cbd5e1');
  private readonly sparkColor = new THREE.Color('#f59e0b');

  constructor() {
    const geo = new THREE.IcosahedronGeometry(0.16, 0);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });

    this.mesh = new THREE.InstancedMesh(geo, mat, this.maxCount);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;

    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < this.maxCount; i++) {
      this.mesh.setMatrixAt(i, zero);
      this.mesh.setColorAt(i, this.dustColor);
      this.particles.push({
        active: false,
        age: 0,
        life: 0.5,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        scale0: 0.5,
        scale1: 1.5,
        isSpark: false,
      });
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  public emit(worldPos: THREE.Vector3, isSpark: boolean): void {
    const p = this.particles[this.cursor];
    this.cursor = (this.cursor + 1) % this.maxCount;

    p.active = true;
    p.age = 0;
    p.life = isSpark ? 0.24 + Math.random() * 0.14 : 0.42 + Math.random() * 0.22;
    p.isSpark = isSpark;
    p.pos.copy(worldPos);
    p.pos.x += (Math.random() - 0.5) * 0.18;
    p.pos.z += (Math.random() - 0.5) * 0.18;

    if (isSpark) {
      p.vel.set((Math.random() - 0.5) * 4.5, 2.2 + Math.random() * 2.5, (Math.random() - 0.5) * 4.5);
      p.scale0 = 0.55;
      p.scale1 = 0.05;
      this.mesh.setColorAt(this.cursor === 0 ? this.maxCount - 1 : this.cursor - 1, this.sparkColor);
    } else {
      p.vel.set((Math.random() - 0.5) * 1.4, 0.7 + Math.random() * 0.8, (Math.random() - 0.5) * 1.4);
      p.scale0 = 0.65;
      p.scale1 = 2.1;
      this.mesh.setColorAt(this.cursor === 0 ? this.maxCount - 1 : this.cursor - 1, this.dustColor);
    }
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  public update(dt: number): void {
    const safeDt = Math.min(Math.max(dt, 0.001), 0.05);
    let dirty = false;
    for (let i = 0; i < this.maxCount; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      dirty = true;
      p.age += safeDt;
      if (p.age >= p.life) {
        p.active = false;
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.mesh.setMatrixAt(i, this.dummy.matrix);
        continue;
      }

      const t = p.age / p.life;
      if (p.isSpark) p.vel.y -= 11.0 * safeDt;
      p.pos.addScaledVector(p.vel, safeDt);

      const s = (p.scale0 + (p.scale1 - p.scale0) * t) * (1 - t * 0.45);
      this.dummy.position.copy(p.pos);
      this.dummy.scale.set(s, s, s);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(i, this.dummy.matrix);
    }
    if (dirty) {
      this.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
