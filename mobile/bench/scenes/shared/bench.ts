// Benchmark marks. The host (a WebView shell or a ThreeRT native shell) installs `globalThis.__bench`
// before the bundle runs and logs one `[bench] <name> <ms since process start> <json>` line per
// mark. In a plain browser `__bench` is absent and every call is a no-op.

type Bench = { mark(name: string, extra?: Record<string, unknown>): void };

export function mark(name: string, extra?: Record<string, unknown>): void {
  (globalThis as { __bench?: Bench }).__bench?.mark(name, extra);
}

type Backend = { isWebGPUBackend?: boolean; isWebGLBackend?: boolean };

/**
 * Emits `first-frame` and `frames` from inside an animation loop.
 *
 * `first-frame` fires at the top of the animation-loop callback that follows the first frame
 * rendered with the whole scene in it (`end(true)`), i.e. one frame later, after the browser had
 * the chance to present it. `frames` fires after `count` more frames with the average and p95
 * interval between animation-loop callbacks, and the average and p95 time spent inside the
 * callback (`js*`: JavaScript and command submission, not GPU time).
 */
export class FrameProbe {
  private rendered = false;
  private first = false;
  private done = false;
  private last = 0;
  private start = 0;
  private readonly intervals: number[] = [];
  private readonly js: number[] = [];

  constructor(
    private readonly renderer: { backend: Backend; domElement: HTMLCanvasElement },
    private readonly count = 300,
  ) {}

  /** Call first thing in the animation-loop callback with its `time` argument. */
  begin(time?: number): void {
    const now = performance.now();
    const t = time ?? now;
    this.start = now;
    if (this.done) return;
    if (this.first) {
      this.intervals.push(t - this.last);
      this.last = t;
    } else if (this.rendered) {
      this.first = true;
      this.last = t;
      const backend = this.renderer.backend;
      const canvas = this.renderer.domElement;
      const g = globalThis as { navigator?: { gpu?: unknown }; isSecureContext?: boolean };
      mark("first-frame", {
        backend: backend.isWebGPUBackend ? "webgpu" : backend.isWebGLBackend ? "webgl2" : "unknown",
        width: canvas.width,
        height: canvas.height,
        dpr: globalThis.devicePixelRatio ?? 1,
        // Why a WebView fell back to WebGL2: no navigator.gpu at all, or not a secure context.
        navigatorGpu: g.navigator?.gpu !== undefined,
        secure: g.isSecureContext ?? null,
      });
    }
  }

  /** Call after `renderer.render()`; `complete` means everything the scene shows is in this frame. */
  end(complete = true): void {
    if (this.done) return;
    if (complete) this.rendered = true;
    if (!this.first) return;
    if (this.js.length < this.intervals.length) this.js.push(performance.now() - this.start);
    if (this.intervals.length >= this.count) {
      this.done = true;
      mark("frames", {
        n: this.intervals.length,
        avg: round(mean(this.intervals)),
        p95: round(p95(this.intervals)),
        jsAvg: round(mean(this.js)),
        jsP95: round(p95(this.js)),
      });
    }
  }
}

function mean(v: number[]): number {
  return v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
}

function p95(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)] ?? 0;
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
