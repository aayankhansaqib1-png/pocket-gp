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
    desc: 'All-round baseline setup',
    config: { rideHeight: 52, rearWing: 50, finalDrive: 50, tirePressure: 48 },
  },
  topSpeed: {
    label: 'Low Drag',
    desc: 'Main straight rocket (watch T3–4 kerbs!)',
    config: { rideHeight: 22, rearWing: 18, finalDrive: 24, tirePressure: 74 },
  },
  technical: {
    label: 'High Grip',
    desc: 'Planted apexes & rapid corner exit',
    config: { rideHeight: 65, rearWing: 84, finalDrive: 76, tirePressure: 22 },
  },
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Converts the 4 garage slider values (0..100) into visual 3D offsets
 * and stable arcade physics parameters (+18% punchier acceleration & top speed).
 */
export function computeDerivedStats(tuning: TuningConfig): DerivedPhysicsStats {
  const rh = clamp01(tuning.rideHeight / 100);
  const rw = clamp01(tuning.rearWing / 100);
  const fd = clamp01(tuning.finalDrive / 100);
  const tp = clamp01(tuning.tirePressure / 100);

  // +19% top speed over original baseline (~146 km/h balanced, ~132–162 km/h across setups)
  const baseTopSpeedMs = 40.5;
  const topSpeedMs =
    baseTopSpeedMs +
    (0.5 - rw) * 5.0 +
    (0.5 - fd) * 4.6 +
    (0.5 - rh) * 1.8 +
    (tp - 0.5) * 1.5;

  // +20% punchier acceleration off the line and down the straights
  const accelMs2 =
    18.6 +
    (fd - 0.5) * 7.2 +
    (0.5 - tp) * 1.0;

  const mechanicalGrip = 1.08 + (0.5 - tp) * 0.34 + (0.5 - rh) * 0.14;
  const aeroDownforce = 0.24 + rw * 0.68;
  const driftFactor = 0.85 + tp * 0.44 + (1.0 - rw) * 0.20;
  const aeroDrag = 0.0022 + rw * 0.0014 + rh * 0.0005;

  const bottomOutRisk = rh < 0.45 ? clamp01((0.45 - rh) / 0.45) : 0;

  const chassisYOffset = -0.042 + rh * 0.094;
  const rearWingPitchRad = -0.10 + rw * 0.42;

  const rideHeightMm = Math.round(25 + rh * 45);
  const wingAngleDeg = Math.round(2 + rw * 20);
  const finalDriveRatio = (3.2 + fd * 1.4).toFixed(2) + ':1';
  const tirePsi = (14 + tp * 12).toFixed(1) + ' PSI';
  const estTopKmh = Math.round(topSpeedMs * 3.6);
  const accelScore = Math.round(clamp01((accelMs2 - 14.0) / 9.2) * 100);
  const gripScore = Math.round(clamp01((mechanicalGrip + aeroDownforce * 0.6 - 0.92) / 0.92) * 100);
  const stabilityScore = Math.round(clamp01(0.68 + (0.5 - rh) * 0.32 + rw * 0.32 - tp * 0.22) * 100);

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
