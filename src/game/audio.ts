/**
 * Clean, warm procedural Web Audio API sound effects synthesizer for Pocket GP.
 * - Warm racing engine: sawtooth + triangle sub + sine body -> soft-clipping WaveShaper ->
 *   dynamic low-pass filter (220 Hz idle -> 1400 Hz redline) -> DynamicsCompressor -> 0.22 master gain
 * - Virtual 4-speed sequential gear shifts & subtle lift-off exhaust burble
 * - Bandpass-filtered tire scrub (900-1800 Hz, low volume) only during high lateral slip
 * - Rhythmic low-frequency kerb thump (70-110 Hz) over kerb_zones
 * - Sound effects ONLY — NO background music, zero external audio assets.
 */
const MASTER_VOLUME = 0.22;

function makeSoftClipCurve(drive = 1.85): Float32Array<ArrayBuffer> {
  const n = 1024;
  const buf = new ArrayBuffer(n * 4);
  const curve = new Float32Array(buf);
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * drive) / norm;
  }
  return curve;
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private muted = false;
  private running = false;

  // Engine voice nodes
  private oscSaw: OscillatorNode | null = null;
  private oscSub: OscillatorNode | null = null;
  private oscBody: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  // Tire scrub noise nodes (900 Hz - 1800 Hz bandpass)
  private scrubFilter: BiquadFilterNode | null = null;
  private scrubGain: GainNode | null = null;

  // Dedicated Serrated Kerb Rumble Generator (*brrrrrt* — essential tactile cue on iPhone & desktop)
  private kerbOscTri: OscillatorNode | null = null;
  private kerbOscSaw: OscillatorNode | null = null;
  private kerbNoiseFilter: BiquadFilterNode | null = null;
  private kerbPulseLfo: OscillatorNode | null = null;
  private kerbOutGain: GainNode | null = null;

  // Shift & lift-off burble state driven 1-to-1 by the 5-speed physics gearbox
  private shiftDipUntil = 0;
  private prevThrottle = 0;
  private burbleUntil = 0;
  private lastWallBumpTime = 0;

  constructor() {
    // Keep iOS / WebKit AudioContext alive across taps and app background/foreground switches
    const tryResume = () => {
      if (this.ctx && this.ctx.state !== 'running') {
        void this.ctx.resume().catch(() => undefined);
      }
    };
    window.addEventListener('pointerdown', tryResume, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        tryResume();
      }
    });
  }

  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();

      // Master dynamics compressor keeps every sound smooth, warm, and never clipping
      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.setValueAtTime(-14, this.ctx.currentTime);
      this.compressor.knee.setValueAtTime(18, this.ctx.currentTime);
      this.compressor.ratio.setValueAtTime(4, this.ctx.currentTime);
      this.compressor.attack.setValueAtTime(0.006, this.ctx.currentTime);
      this.compressor.release.setValueAtTime(0.14, this.ctx.currentTime);

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : MASTER_VOLUME;

      this.compressor.connect(this.masterGain);
      this.masterGain.connect(this.ctx.destination);

      this.setupContinuousVoices();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(mute: boolean): void {
    this.muted = mute;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(mute ? 0 : MASTER_VOLUME, this.ctx.currentTime, 0.03);
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  private setupContinuousVoices(): void {
    if (!this.ctx || !this.compressor) return;
    const now = this.ctx.currentTime;

    // 1. Warm Racing Engine: sawtooth + triangle sub + sine body -> soft-clip -> dual low-pass
    const engineMix = this.ctx.createGain();
    engineMix.gain.value = 0.85;

    const sawGain = this.ctx.createGain();
    sawGain.gain.value = 0.34;
    this.oscSaw = this.ctx.createOscillator();
    this.oscSaw.type = 'sawtooth';
    this.oscSaw.frequency.setValueAtTime(52, now);

    const subGain = this.ctx.createGain();
    subGain.gain.value = 0.62;
    this.oscSub = this.ctx.createOscillator();
    this.oscSub.type = 'triangle';
    this.oscSub.frequency.setValueAtTime(26, now);

    const bodyGain = this.ctx.createGain();
    bodyGain.gain.value = 0.28;
    this.oscBody = this.ctx.createOscillator();
    this.oscBody.type = 'sine';
    this.oscBody.frequency.setValueAtTime(52, now);

    const shaper = this.ctx.createWaveShaper();
    shaper.curve = makeSoftClipCurve(1.85);
    shaper.oversample = '2x';

    // Primary resonant low-pass opens smoothly from ~220 Hz idle to ~1,400 Hz redline
    this.engineFilter = this.ctx.createBiquadFilter();
    this.engineFilter.type = 'lowpass';
    this.engineFilter.frequency.setValueAtTime(220, now);
    this.engineFilter.Q.setValueAtTime(1.55, now);

    // Secondary gentle low-pass to remove any harsh top-end fizz
    const warmShelf = this.ctx.createBiquadFilter();
    warmShelf.type = 'lowpass';
    warmShelf.frequency.setValueAtTime(2100, now);
    warmShelf.Q.setValueAtTime(0.7, now);

    this.engineGain = this.ctx.createGain();
    this.engineGain.gain.setValueAtTime(0, now);

    this.oscSaw.connect(sawGain);
    this.oscSub.connect(subGain);
    this.oscBody.connect(bodyGain);
    sawGain.connect(engineMix);
    subGain.connect(engineMix);
    bodyGain.connect(engineMix);

    engineMix.connect(shaper);
    shaper.connect(this.engineFilter);
    this.engineFilter.connect(warmShelf);
    warmShelf.connect(this.engineGain);
    this.engineGain.connect(this.compressor);

    this.oscSaw.start(now);
    this.oscSub.start(now);
    this.oscBody.start(now);

    // 2. Tire Scrub: Bandpass-filtered white noise (900 Hz - 1800 Hz, gentle low volume)
    const bufferSize = this.ctx.sampleRate * 2;
    const noiseBuf = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    const noiseSrc = this.ctx.createBufferSource();
    noiseSrc.buffer = noiseBuf;
    noiseSrc.loop = true;

    this.scrubFilter = this.ctx.createBiquadFilter();
    this.scrubFilter.type = 'bandpass';
    this.scrubFilter.frequency.setValueAtTime(1150, now);
    this.scrubFilter.Q.setValueAtTime(3.2, now);

    this.scrubGain = this.ctx.createGain();
    this.scrubGain.gain.setValueAtTime(0, now);

    noiseSrc.connect(this.scrubFilter);
    this.scrubFilter.connect(this.scrubGain);
    this.scrubGain.connect(this.compressor);
    noiseSrc.start(now);

    // 3. Dedicated Serrated Kerb Rumble Generator (*brrrrrt*):
    //    Low-passed 110 Hz triangle + sawtooth thump + short filtered noise burst,
    //    amplitude-modulated by a speed-synced square pulse wave (18 Hz @ 20 km/h -> 52 Hz @ 120 km/h)!
    const kerbSourceMix = this.ctx.createGain();
    kerbSourceMix.gain.setValueAtTime(1.0, now);

    this.kerbOscTri = this.ctx.createOscillator();
    this.kerbOscTri.type = 'triangle';
    this.kerbOscTri.frequency.setValueAtTime(110, now);

    const triGain = this.ctx.createGain();
    triGain.gain.setValueAtTime(0.68, now);

    this.kerbOscSaw = this.ctx.createOscillator();
    this.kerbOscSaw.type = 'sawtooth';
    this.kerbOscSaw.frequency.setValueAtTime(110, now);

    const sawKerbGain = this.ctx.createGain();
    sawKerbGain.gain.setValueAtTime(0.42, now);

    const kerbLP = this.ctx.createBiquadFilter();
    kerbLP.type = 'lowpass';
    kerbLP.frequency.setValueAtTime(240, now);
    kerbLP.Q.setValueAtTime(2.2, now);

    // Short filtered noise burst layer for crisp serrated rubber slap on every stripe
    const kerbNoiseSrc = this.ctx.createBufferSource();
    kerbNoiseSrc.buffer = noiseBuf;
    kerbNoiseSrc.loop = true;

    this.kerbNoiseFilter = this.ctx.createBiquadFilter();
    this.kerbNoiseFilter.type = 'bandpass';
    this.kerbNoiseFilter.frequency.setValueAtTime(340, now);
    this.kerbNoiseFilter.Q.setValueAtTime(1.6, now);

    const kerbNoiseGain = this.ctx.createGain();
    kerbNoiseGain.gain.setValueAtTime(0.55, now);

    // Pulse-wave chopper gate (square LFO oscillates gate between ~0.08 and ~1.0 -> crisp *brrrrrt*!)
    const kerbChopper = this.ctx.createGain();
    kerbChopper.gain.setValueAtTime(0.54, now);

    this.kerbPulseLfo = this.ctx.createOscillator();
    this.kerbPulseLfo.type = 'square';
    this.kerbPulseLfo.frequency.setValueAtTime(22, now);

    const pulseDepth = this.ctx.createGain();
    pulseDepth.gain.setValueAtTime(0.46, now);

    this.kerbOutGain = this.ctx.createGain();
    this.kerbOutGain.gain.setValueAtTime(0, now);

    this.kerbOscTri.connect(triGain);
    this.kerbOscSaw.connect(sawKerbGain);
    triGain.connect(kerbLP);
    sawKerbGain.connect(kerbLP);
    kerbLP.connect(kerbSourceMix);

    kerbNoiseSrc.connect(this.kerbNoiseFilter);
    this.kerbNoiseFilter.connect(kerbNoiseGain);
    kerbNoiseGain.connect(kerbSourceMix);

    this.kerbPulseLfo.connect(pulseDepth);
    pulseDepth.connect(kerbChopper.gain);

    kerbSourceMix.connect(kerbChopper);
    kerbChopper.connect(this.kerbOutGain);
    this.kerbOutGain.connect(this.compressor);

    this.kerbOscTri.start(now);
    this.kerbOscSaw.start(now);
    kerbNoiseSrc.start(now);
    this.kerbPulseLfo.start(now);

    this.running = true;
  }

  /**
   * Trigger a crisp exhaust pop + brief 80ms pitch/gain dip synced 1-to-1 with 5-speed gearbox shifts.
   */
  public triggerShift(direction: 'up' | 'down'): void {
    if (!this.ctx || !this.compressor) return;
    const now = this.ctx.currentTime;
    this.shiftDipUntil = now + (direction === 'up' ? 0.085 : 0.055);
    if (this.muted) return;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(direction === 'up' ? 115 : 145, now);
    osc.frequency.exponentialRampToValueAtTime(direction === 'up' ? 56 : 82, now + 0.06);
    gain.gain.setValueAtTime(direction === 'up' ? 0.16 : 0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);
    osc.connect(gain);
    gain.connect(this.compressor);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  /**
   * Update continuous driving audio every frame using real 5-speed gearbox RPM (0..1).
   */
  public updateDriving(
    active: boolean,
    speedNorm: number,
    gearboxRpmRatio: number,
    throttle: number,
    slipIntensity: number,
    kerbIntensity: number,
    bottomOut: boolean,
    speedKmh = 0
  ): void {
    if (!this.ctx || !this.running) return;
    const now = this.ctx.currentTime;

    if (!active) {
      this.engineGain?.gain.setTargetAtTime(0, now, 0.09);
      this.scrubGain?.gain.setTargetAtTime(0, now, 0.06);
      this.kerbOutGain?.gain.setTargetAtTime(0, now, 0.05);
      return;
    }

    // Detect throttle lift-off at speed -> subtle exhaust burble!
    if (this.prevThrottle > 0.4 && throttle < 0.1 && speedNorm > 0.25) {
      this.burbleUntil = now + 0.44;
    }
    this.prevThrottle = throttle;

    const gearRpm = Math.max(0, Math.min(1.05, gearboxRpmRatio));
    const isShifting = now < this.shiftDipUntil;
    const isBurbling = now < this.burbleUntil && throttle < 0.15;

    // Subtle organic idle purr wobble & lift-off exhaust flutter
    const idlePurr = speedNorm < 0.04 ? Math.sin(now * 28) * 1.4 : 0;
    const burbleMod = isBurbling ? Math.sin(now * 58) * 0.14 : 0;

    // Warm motorsport fundamental: 48 Hz idle purr -> ~172 Hz redline (never piercing!)
    const loadPitch = throttle * 7.5;
    const shiftDip = isShifting ? 0.86 : 1.0;
    const fundHz = (48 + gearRpm * 122 + loadPitch + idlePurr) * shiftDip;

    this.oscSaw?.frequency.setTargetAtTime(fundHz, now, 0.03);
    this.oscSub?.frequency.setTargetAtTime(fundHz * 0.5, now, 0.03);
    this.oscBody?.frequency.setTargetAtTime(fundHz, now, 0.03);

    // Filter cutoff opens smoothly from ~220 Hz idle to ~1,400 Hz full-throttle redline
    const cutoffHz =
      220 +
      Math.pow(gearRpm, 1.1) * 860 +
      throttle * 320 +
      (isBurbling ? Math.sin(now * 44) * 90 : 0);
    this.engineFilter?.frequency.setTargetAtTime(
      Math.max(190, Math.min(1420, isShifting ? cutoffHz * 0.65 : cutoffHz)),
      now,
      0.04
    );

    const engVol =
      (0.18 + throttle * 0.15 + gearRpm * 0.09 + burbleMod) * (isShifting ? 0.58 : 1.0);
    this.engineGain?.gain.setTargetAtTime(Math.max(0.08, engVol), now, 0.04);

    // Tire scrub: bandpass noise (900-1800 Hz) fading in smoothly ONLY during high lateral slip
    const cleanSlip = slipIntensity > 0.12 ? (slipIntensity - 0.12) / 0.88 : 0;
    const scrubVol = cleanSlip * cleanSlip * 0.16;
    const scrubFreq = 900 + cleanSlip * 900;
    this.scrubFilter?.frequency.setTargetAtTime(scrubFreq, now, 0.05);
    this.scrubGain?.gain.setTargetAtTime(scrubVol, now, 0.05);

    // Serrated Kerb Rumble (*brrrrrt*): 110 Hz thump + filtered noise burst pulsed at 18 Hz (20 km/h) -> 52 Hz (120 km/h)
    if (kerbIntensity > 0.02) {
      const kmhClamped = Math.max(10, Math.min(130, speedKmh || speedNorm * 125));
      const pulseHz = 18 + Math.max(0, Math.min(1, (kmhClamped - 20) / 100)) * 34; // 18 Hz @ 20 km/h -> 52 Hz @ 120 km/h
      const thumpHz = bottomOut ? 122 : 104 + speedNorm * 16; // ~110 Hz core thump
      this.kerbOscTri?.frequency.setTargetAtTime(thumpHz, now, 0.02);
      this.kerbOscSaw?.frequency.setTargetAtTime(thumpHz * 0.99, now, 0.02);
      this.kerbNoiseFilter?.frequency.setTargetAtTime(bottomOut ? 520 : 280 + speedNorm * 220, now, 0.025);
      this.kerbPulseLfo?.frequency.setTargetAtTime(pulseHz, now, 0.02);
      const kerbVol = (bottomOut ? 0.85 : 0.62) * Math.max(0.45, kerbIntensity);
      this.kerbOutGain?.gain.setTargetAtTime(kerbVol, now, 0.015);
    } else {
      this.kerbOutGain?.gain.setTargetAtTime(0, now, 0.035);
    }
  }

  public playWallBump(impactStrength: number): void {
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    if (now - this.lastWallBumpTime < 0.2) return;
    this.lastWallBumpTime = now;

    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.13);

    const vol = Math.min(0.45, 0.14 + impactStrength * 0.3);
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);

    osc.connect(gain);
    gain.connect(this.compressor);
    osc.start(now);
    osc.stop(now + 0.16);
  }

  public playCountdownBeep(isGo: boolean): void {
    this.unlock();
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();

    osc.type = isGo ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(isGo ? 784 : 440, now);
    if (isGo) {
      osc.frequency.setValueAtTime(1046.5, now + 0.08);
    }

    const dur = isGo ? 0.4 : 0.17;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(isGo ? 0.42 : 0.3, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    osc.connect(gain);
    gain.connect(this.compressor);
    osc.start(now);
    osc.stop(now + dur + 0.02);
  }

  public playCheckpointChime(isLapComplete: boolean): void {
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    const notes = isLapComplete ? [659.25, 880.0, 1046.5] : [698.46, 880.0];
    notes.forEach((freq, i) => {
      if (!this.ctx || !this.compressor) return;
      const t = now + i * 0.075;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(isLapComplete ? 0.28 : 0.18, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
      osc.connect(gain);
      gain.connect(this.compressor);
      osc.start(t);
      osc.stop(t + 0.24);
    });
  }

  public playFinishFanfare(): void {
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    const chord = [523.25, 659.25, 783.99, 1046.5];
    chord.forEach((freq, i) => {
      if (!this.ctx || !this.compressor) return;
      const t = now + i * 0.095;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.32, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.56);
      osc.connect(gain);
      gain.connect(this.compressor);
      osc.start(t);
      osc.stop(t + 0.58);
    });
  }

  public playRespawnSfx(): void {
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(300, now);
    osc.frequency.exponentialRampToValueAtTime(580, now + 0.15);
    gain.gain.setValueAtTime(0.2, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.17);
    osc.connect(gain);
    gain.connect(this.compressor);
    osc.start(now);
    osc.stop(now + 0.18);
  }

  /**
   * Subtle frosted notification chime for player join/leave toasts (respects mute).
   */
  public playNotificationChime(type: 'join' | 'leave'): void {
    if (!this.ctx || !this.compressor || this.muted) return;
    const now = this.ctx.currentTime;
    const notes = type === 'join' ? [587.33, 880.0] : [523.25, 415.3];
    notes.forEach((freq, i) => {
      if (!this.ctx || !this.compressor) return;
      const t = now + i * 0.065;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.11, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
      osc.connect(gain);
      gain.connect(this.compressor);
      osc.start(t);
      osc.stop(t + 0.18);
    });
  }
}
