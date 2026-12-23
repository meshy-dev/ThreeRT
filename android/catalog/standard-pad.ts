// The Web Gamepad standard layout. Opt in only for pages which poll it.
// A single logical pad, like Pad.java, irrespective of physical controller ids.
import type { PadEvent } from "./controls.ts";
import type { GamepadButton } from "./manifest.ts";

const slots: Record<GamepadButton, number> = {
  a: 0, b: 1, x: 2, y: 3, l1: 4, r1: 5, l2: 6, r2: 7, select: 8, start: 9,
  l3: 10, r3: 11, up: 12, down: 13, left: 14, right: 15,
};

function unit(v: number) { return Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0; }

export class StandardPad {
  private axes = [0, 0, 0, 0];
  private values = new Float32Array(17);
  private down = 0;
  // A tap can start and finish between two game frames. Latch it for one
  // sample. Never latch across a focus change or a controller cancellation.
  private taps = 0;
  private releasedAt = new Float64Array(17);
  private seen = false;
  private timestamp = 0;
  private snapshot?: Gamepad;

  input(e: PadEvent) {
    if (e.type === "cancel") return this.reset();
    this.snapshot = undefined;
    this.timestamp = performance.now();
    if (e.type === "axis") {
      this.axes[0] = unit(e.lx);
      this.axes[1] = unit(e.ly);
      this.axes[2] = unit(e.rx);
      this.axes[3] = unit(e.ry);
      if (e.lt !== undefined) this.values[6] = Math.max(0, unit(e.lt));
      if (e.rt !== undefined) this.values[7] = Math.max(0, unit(e.rt));
      if (this.axes.some(v => v !== 0) || this.values[6] || this.values[7]) this.seen = true;
    } else if (e.type === "button" && Object.hasOwn(slots, e.code)) {
      const i = slots[e.code], bit = 1 << i;
      if (e.down) {
        if (!(this.down & bit)) this.taps |= bit;
        this.seen = true;
        this.down |= bit;
      } else {
        this.down &= ~bit;
        if (this.taps & bit) this.releasedAt[i] = this.timestamp;
      }
    }
  }

  poll = (): (Gamepad | null)[] => {
    if (!this.seen) return [];
    if (!this.snapshot) {
      // Drop obsolete taps during a load or long shader compilation.
      const now = performance.now();
      let presses = this.down;
      for (let i = 0; i < 17 && this.taps; ++i) {
        if (this.taps & (1 << i) && now - this.releasedAt[i] < 250) presses |= 1 << i;
      }
      const buttons = Array.from(this.values, (analog, i) => {
        const value = analog || ((presses >> i) & 1);
        return Object.freeze({ pressed: !!(presses & (1 << i)) || value >= .5, touched: value > 0, value });
      });
      const sample = Object.freeze({
        id: "ThreeRT Controller", index: 0, connected: true, mapping: "standard",
        axes: Object.freeze(this.axes.slice()), buttons: Object.freeze(buttons),
        timestamp: this.timestamp, vibrationActuator: (globalThis as { __rumble?: unknown }).__rumble ?? null,
      }) as unknown as Gamepad;
      const released = presses & ~this.down;
      this.taps = 0;
      if (!released) this.snapshot = sample;
      return [sample];
    }
    return [this.snapshot];
  };

  reset() {
    this.axes.fill(0);
    this.values.fill(0);
    this.down = this.taps = 0;
    this.seen = false;
    this.snapshot = undefined;
  }
}
