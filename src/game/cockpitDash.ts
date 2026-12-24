import * as THREE from 'three';

export interface DashTelemetryState {
  speedKmh: number;
  gearLabel: string; // 'N', '1'..'6', 'R'
  rpmRatio: number;  // 0..1
  rpmValue: number;  // e.g. 2500..12500
  isIdleMode?: boolean;
}

const CANVAS_W = 256;
const CANVAS_H = 128;
const LED_COUNT = 12;
const MIN_REDRAW_INTERVAL_MS = 50; // ~20 FPS cap for locked 60 FPS on iPhone & Android

/**
 * Lightweight self-lit F1 / Formula SAE cockpit digital telemetry screen (256x128 CanvasTexture).
 * Mounted ONLY on the local player's steering wheel dash bezel so remote karts cost zero GPU memory.
 */
export class CockpitDashDisplay {
  public readonly mesh: THREE.Mesh;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly material: THREE.MeshBasicMaterial;

  private lastDrawMs = -9999;
  private lastKey = '';

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not acquire 2D canvas context for CockpitDashDisplay');
    }
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;

    // Sized to fit cleanly inside steering_wheel_mesh's Dash_Display bezel (0.095m x 0.040m)
    this.geometry = new THREE.PlaneGeometry(0.091, 0.041);
    this.material = new THREE.MeshBasicMaterial({
      map: this.texture,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'cockpit_live_dash';
    // Flush on +Z face of Dash_Display (max.z = 0.016) with +0.004m forward offset -> zero Z-fighting!
    this.mesh.position.set(0, 0.022, 0.020);
    this.mesh.renderOrder = 3;

    // Initial live idle readout (0 KM/H, N, subtle glowing idle RPM)
    this.update({ speedKmh: 0, gearLabel: 'N', rpmRatio: 0.09, rpmValue: 2500, isIdleMode: true }, 0, true);
  }

  public update(state: DashTelemetryState, nowMs: number, force = false): void {
    if (!force && nowMs - this.lastDrawMs < MIN_REDRAW_INTERVAL_MS) {
      return;
    }

    const speed = Math.max(0, Math.round(state.speedKmh));
    const gear = state.gearLabel || 'N';
    const rpmRatio = THREE.MathUtils.clamp(state.rpmRatio, 0, 1);
    const rpmTenths = (Math.max(0, state.rpmValue) / 1000).toFixed(1);

    const isRedline = !state.isIdleMode && gear !== 'N' && gear !== 'R' && rpmRatio >= 0.90;
    const flashPhase = isRedline ? (Math.floor(nowMs / 95) & 1) : 0;

    // In Lobby/Garage idle mode, give a subtle alive 1-2 green LED breathing pulse
    const litLeds = state.isIdleMode
      ? (Math.sin(nowMs * 0.004) > 0 ? 2 : 1)
      : isRedline
        ? LED_COUNT
        : Math.round(THREE.MathUtils.clamp((rpmRatio - 0.14) / 0.78, 0, 1) * LED_COUNT);

    // Quantize RPM bar pixels (2px steps) to avoid unnecessary GPU texture uploads when steady
    const barStep = Math.round(rpmRatio * 88);
    const key = `${speed}|${gear}|${litLeds}|${isRedline ? 1 : 0}|${flashPhase}|${rpmTenths}|${barStep}`;
    if (!force && key === this.lastKey) {
      return;
    }

    this.lastKey = key;
    this.lastDrawMs = nowMs;
    this.draw(speed, gear, rpmRatio, rpmTenths, litLeds, isRedline, flashPhase);
    this.texture.needsUpdate = true;
  }

  private draw(
    speedKmh: number,
    gear: string,
    rpmRatio: number,
    rpmTenths: string,
    litLeds: number,
    isRedline: boolean,
    flashPhase: number
  ): void {
    const ctx = this.ctx;

    // 1. Deep OLED dark screen backdrop + subtle motorsport bezel border
    ctx.fillStyle = '#060a14';
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, CANVAS_W - 4, CANVAS_H - 4);

    // 2. Top Row: 12 LED Shift Lights (Green -> Yellow -> Red; flashing Cyan/Red at shift point)
    const ledStartX = 11;
    const ledY = 9;
    const ledW = 16;
    const ledH = 12;
    const ledGap = 3.8;

    for (let i = 0; i < LED_COUNT; i++) {
      const lx = ledStartX + i * (ledW + ledGap);
      const isLit = i < litLeds;

      if (isRedline) {
        ctx.fillStyle = flashPhase === 0 ? '#22d3ee' : '#ff2a4b';
      } else if (isLit) {
        if (i < 4) ctx.fillStyle = '#22c55e';      // Green
        else if (i < 8) ctx.fillStyle = '#facc15'; // Yellow
        else ctx.fillStyle = '#ef4444';            // Red
      } else {
        ctx.fillStyle = '#162033';
      }

      ctx.beginPath();
      ctx.roundRect(lx, ledY, ledW, ledH, 3);
      ctx.fill();

      // Tiny bright top-edge specular gleam on lit LEDs
      if (isLit || isRedline) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.42)';
        ctx.fillRect(lx + 2, ledY + 1.5, ledW - 4, 2.5);
      }
    }

    // Subtle divider line below shift lights
    ctx.fillStyle = '#141e30';
    ctx.fillRect(10, 26, CANVAS_W - 20, 1.5);

    // 3. Center-Left: Live Digital Speed (KM/H)
    ctx.fillStyle = '#f8fafc';
    ctx.font = '900 54px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(speedKmh), 146, 62);

    ctx.fillStyle = '#38bdf8';
    ctx.font = '800 12px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('KM/H', 146, 91);

    // Tiny status label on far left
    ctx.fillStyle = '#64748b';
    ctx.font = '800 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('SPD', 13, 39);

    // 4. Center-Right: Bold Boxed Gear Indicator ('N', '1'-'6', 'R')
    const boxX = 166;
    const boxY = 32;
    const boxW = 78;
    const boxH = 62;

    const gearAccent =
      isRedline
        ? flashPhase === 0
          ? '#22d3ee'
          : '#ff2a4b'
        : gear === 'N'
          ? '#22d3ee'
          : gear === 'R'
            ? '#f59e0b'
            : '#3b82f6';

    ctx.fillStyle = isRedline ? 'rgba(239, 68, 68, 0.22)' : 'rgba(15, 23, 42, 0.92)';
    ctx.strokeStyle = gearAccent;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#94a3b8';
    ctx.font = '800 9px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('GEAR', boxX + boxW * 0.5, boxY + 10);

    ctx.fillStyle = isRedline ? '#ffffff' : gear === 'N' ? '#67e8f9' : gear === 'R' ? '#fbbf24' : '#ffffff';
    ctx.font = '900 42px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(gear, boxX + boxW * 0.5, boxY + 39);

    // 5. Bottom Row: Horizontal RPM Progress Bar + Numeric RPM (e.g. "9.4k")
    const barX = 12;
    const barY = 104;
    const barW = 176;
    const barH = 13;

    ctx.fillStyle = '#131c2e';
    ctx.beginPath();
    ctx.roundRect(barX, barY, barW, barH, 4);
    ctx.fill();

    const fillW = Math.max(4, Math.round(barW * rpmRatio));
    const grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
    grad.addColorStop(0.0, '#22c55e');
    grad.addColorStop(0.55, '#facc15');
    grad.addColorStop(0.84, '#f97316');
    grad.addColorStop(1.0, isRedline && flashPhase === 0 ? '#22d3ee' : '#ef4444');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(barX, barY, fillW, barH, 4);
    ctx.fill();

    // Crisp segmented tick marks across the RPM bar
    ctx.fillStyle = 'rgba(6, 10, 20, 0.55)';
    for (let t = 1; t < 8; t++) {
      ctx.fillRect(barX + Math.round((barW * t) / 8), barY, 2, barH);
    }

    // Numeric RPM readout (e.g., "9.4k")
    ctx.fillStyle = isRedline ? '#67e8f9' : '#e2e8f0';
    ctx.font = '800 14px "JetBrains Mono", ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${rpmTenths}k`, CANVAS_W - 11, barY + barH * 0.5 + 0.5);
  }

  public dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
