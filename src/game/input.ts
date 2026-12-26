export interface DrivingInput {
  /** -1 = full right, +1 = full left (counter-clockwise yaw around +Y) */
  steer: number;
  /** Raw unsmoothed steer intent (-1..1) for crisp low-speed response */
  rawSteer: number;
  /** 0..1 */
  throttle: number;
  /** 0..1 */
  brake: number;
  /** Drift / handbrake held */
  drift: boolean;
  /** Edge-triggered instant respawn request */
  respawnPressed: boolean;
  /** Edge-triggered camera mode cycle request (C key) */
  cameraPressed: boolean;
}

export class InputManager {
  private keys = new Set<string>();
  private touchState = {
    left: false,
    right: false,
    gas: false,
    brake: false,
  };
  private respawnQueued = false;
  private cameraQueued = false;
  private smoothedSteer = 0;
  private prevGamepadRespawn = false;
  private prevGamepadCamera = false;
  private readonly polledOutput: DrivingInput = {
    steer: 0,
    rawSteer: 0,
    throttle: 0,
    brake: 0,
    drift: false,
    respawnPressed: false,
    cameraPressed: false,
  };

  constructor() {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  private isTypingInInput(): boolean {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return false;
    const tag = active.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable;
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    const targetTag = (e.target as HTMLElement | null)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || this.isTypingInInput()) return;

    const code = e.code;
    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Space'
    ) {
      e.preventDefault();
    }
    if (code === 'KeyR' && !e.repeat) {
      this.respawnQueued = true;
    }
    if (code === 'KeyC' && !e.repeat) {
      this.cameraQueued = true;
    }
    this.keys.add(code);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private onBlur = (): void => {
    this.keys.clear();
    this.touchState.left = false;
    this.touchState.right = false;
    this.touchState.gas = false;
    this.touchState.brake = false;
  };

  public setTouchControl(control: 'left' | 'right' | 'gas' | 'brake', pressed: boolean): void {
    this.touchState[control] = pressed;
  }

  public triggerRespawn(): void {
    this.respawnQueued = true;
  }

  /**
   * Poll keyboard, mobile touch, and Gamepad with speed-sensitive progressive steering.
   * @param dt Delta time in seconds
   * @param speedNorm Normalized speed (0 = standstill, 1 = top speed) for high-speed stability damping
   */
  public poll(dt: number, speedNorm = 0): DrivingInput {
    const safeDt = Math.min(Math.max(dt, 0.001), 0.05);
    // Completely disable driving/camera/respawn shortcuts whenever a text/chat input is focused!
    if (this.isTypingInInput()) {
      this.keys.clear();
      this.respawnQueued = false;
      this.cameraQueued = false;
      this.smoothedSteer += (0 - this.smoothedSteer) * (1 - Math.exp(-16 * safeDt));
      this.polledOutput.steer = Math.abs(this.smoothedSteer) < 0.004 ? 0 : this.smoothedSteer;
      this.polledOutput.rawSteer = 0;
      this.polledOutput.throttle = 0;
      this.polledOutput.brake = 0;
      this.polledOutput.drift = false;
      this.polledOutput.respawnPressed = false;
      this.polledOutput.cameraPressed = false;
      return this.polledOutput;
    }

    let rawSteer = 0;
    let throttle = 0;
    let brake = 0;
    let drift = false;

    // 1. Keyboard
    const leftKey = this.keys.has('KeyA') || this.keys.has('ArrowLeft');
    const rightKey = this.keys.has('KeyD') || this.keys.has('ArrowRight');
    const upKey = this.keys.has('KeyW') || this.keys.has('ArrowUp');
    const downKey = this.keys.has('KeyS') || this.keys.has('ArrowDown');
    const spaceKey = this.keys.has('Space');

    if (leftKey) rawSteer += 1;
    if (rightKey) rawSteer -= 1;
    if (upKey) throttle = 1;
    if (downKey) brake = 1;
    if (spaceKey) {
      drift = true;
      brake = Math.max(brake, 0.25);
    }

    // 2. Mobile Touch
    if (this.touchState.left) rawSteer += 1;
    if (this.touchState.right) rawSteer -= 1;
    if (this.touchState.gas) throttle = 1;
    if (this.touchState.brake) {
      brake = 1;
      drift = true;
    }

    // 3. Gamepad API
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of pads) {
      if (!pad) continue;
      const axisX = pad.axes[0] ?? 0;
      if (Math.abs(axisX) > 0.1) {
        const mag = (Math.abs(axisX) - 0.1) / 0.9;
        // Mild non-linear response curve for precise center control
        rawSteer = -Math.sign(axisX) * Math.pow(Math.min(1, mag), 1.35);
      }
      const r2 = pad.buttons[7]?.value ?? 0;
      const l2 = pad.buttons[6]?.value ?? 0;
      const btnA = pad.buttons[0]?.pressed ?? false;
      const btnB = pad.buttons[1]?.pressed ?? false;
      const btnX = pad.buttons[2]?.pressed ?? false;
      const btnY = pad.buttons[3]?.pressed ?? false;

      throttle = Math.max(throttle, r2, btnA ? 1 : 0);
      brake = Math.max(brake, l2);
      if (btnB || l2 > 0.4) drift = true;

      if (btnY && !this.prevGamepadRespawn) {
        this.respawnQueued = true;
      }
      if (btnX && !this.prevGamepadCamera) {
        this.cameraQueued = true;
      }
      this.prevGamepadRespawn = btnY;
      this.prevGamepadCamera = btnX;
      break;
    }

    rawSteer = Math.max(-1, Math.min(1, rawSteer));

    // Speed-sensitive steering response:
    // - Fast snappy return-to-center (19 rad/s) so the kart straightens effortlessly on exit
    // - Crisp low-speed turn-in (14 rad/s), smoothly damped at high speed (6.8 rad/s) to kill twitchiness
    const isReversingDir = rawSteer !== 0 && Math.sign(rawSteer) !== Math.sign(this.smoothedSteer);
    const turnInRate = 14.0 - Math.max(0, Math.min(1, speedNorm)) * 7.2;
    const rate = Math.abs(rawSteer) < 0.04 ? 19.0 : isReversingDir ? 18.0 : turnInRate;

    this.smoothedSteer += (rawSteer - this.smoothedSteer) * (1 - Math.exp(-rate * safeDt));
    if (Math.abs(this.smoothedSteer) < 0.004 && rawSteer === 0) {
      this.smoothedSteer = 0;
    }

    const respawnPressed = this.respawnQueued;
    this.respawnQueued = false;
    const cameraPressed = this.cameraQueued;
    this.cameraQueued = false;

    this.polledOutput.steer = this.smoothedSteer;
    this.polledOutput.rawSteer = rawSteer;
    this.polledOutput.throttle = throttle;
    this.polledOutput.brake = brake;
    this.polledOutput.drift = drift;
    this.polledOutput.respawnPressed = respawnPressed;
    this.polledOutput.cameraPressed = cameraPressed;
    return this.polledOutput;
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
  }
}

export function isTouchDevice(): boolean {
  return (
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(pointer: coarse)').matches
  );
}

export function isIOSDevice(): boolean {
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}
