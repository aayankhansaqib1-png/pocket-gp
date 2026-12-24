import type { DerivedPhysicsStats, TuningConfig } from '../types';

export const DEFAULT_TUNING: TuningConfig = {
  rideHeight: 50,
  rearWing: 50,
  finalDrive: 50,
  tirePressure: 50,
};

export const TUNING_PRESETS: Record<string, { label: string; desc: string; config: TuningConfig }> = {
  balanced: {
    label: 'Balanced',
    desc: 'All-round open-wheel baseline (~126 km/h)',
    config: { rideHeight: 52, rearWing: 50, finalDrive: 50, tirePressure: 48 },
  },
  topSpeed: {
    label: 'Low Drag',
    desc: 'High top speed (~135 km/h — watch T3–4 kerbs!)',
    config: { rideHeight: 22, rearWing: 16, finalDrive: 18, tirePressure: 72 },
  },
  technical: {
    label: 'High Grip',
    desc: 'Maximum downforce & snappy corner exit (~119 km/h)',
    config: { rideHeight: 64, rearWing: 86, finalDrive: 80, tirePressure: 22 },
  },
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Realistic Formula SAE / open-wheel racing kart performance envelope:
 * - 0–60 km/h in ~2.2s
 * - 0–100 km/h in ~4.3–4.8s
 * - Top speed ~118–135 km/h (scaled naturally by Rear Wing aero & Final Drive gearing)
 */
export function computeDerivedStats(tuning: TuningConfig): DerivedPhysicsStats {
  const rh = clamp01(tuning.rideHeight / 100);
  const rw = clamp01(tuning.rearWing / 100);
  const fd = clamp01(tuning.finalDrive / 100);
  const tp = clamp01(tuning.tirePressure / 100);

  // Realistic top speed: ~126.5 km/h (35.15 m/s) balanced, ranging ~118–135 km/h across setups
  const baseTopSpeedMs = 35.15;
  const topSpeedMs =
    baseTopSpeedMs +
    (0.5 - rw) * 2.9 +   // Rear wing aero drag trades straight speed for cornering grip
    (0.5 - fd) * 2.4 +   // Tall final drive raises top speed
    (0.5 - rh) * 0.9 +   // Lower ride height cuts underbody drag
    (tp - 0.5) * 0.7;    // Higher PSI lowers rolling drag slightly

  // Realistic progressive torque base (~9.4 m/s^2 balanced -> 0-60 in ~2.2s, 0-100 in ~4.5s)
  const accelMs2 =
    9.4 +
    (fd - 0.5) * 2.3 +   // Shorter final drive boosts launch & corner exit punch
    (0.5 - tp) * 0.40;   // Lower PSI hooks up cleaner off slow corners

  const mechanicalGrip = 1.10 + (0.5 - tp) * 0.34 + (0.5 - rh) * 0.14;
  const aeroDownforce = 0.25 + rw * 0.72;
  const driftFactor = 0.85 + tp * 0.42 + (1.0 - rw) * 0.20;
  const aeroDrag = 0.00185 + rw * 0.00105 + rh * 0.00035;

  const bottomOutRisk = rh < 0.45 ? clamp01((0.45 - rh) / 0.45) : 0;

  const chassisYOffset = -0.042 + rh * 0.094;
  const rearWingPitchRad = -0.10 + rw * 0.42;

  const rideHeightMm = Math.round(25 + rh * 45);
  const wingAngleDeg = Math.round(2 + rw * 20);
  const finalDriveRatio = (3.2 + fd * 1.4).toFixed(2) + ':1';
  const tirePsi = (14 + tp * 12).toFixed(1) + ' PSI';
  const estTopKmh = Math.round(topSpeedMs * 3.6);
  const accelScore = Math.round(clamp01((accelMs2 - 8.2) / 3.4) * 100);
  const gripScore = Math.round(clamp01((mechanicalGrip + aeroDownforce * 0.65 - 0.95) / 0.95) * 100);
  const stabilityScore = Math.round(clamp01(0.68 + (0.5 - rh) * 0.30 + rw * 0.34 - tp * 0.22) * 100);

  return {
    topSpeedMs,
    accelMs2,
    mechanicalGrip,
    aeroDownforce,
    driftFactor,
    aeroDrag,
    bottomOutRisk,
    chassisYOffset,
    rearWingPitchRad,
    display: {
      rideHeightMm,
      wingAngleDeg,
      finalDriveRatio,
      tirePsi,
      estTopKmh,
      accelScore,
      gripScore,
      stabilityScore,
    },
  };
}
