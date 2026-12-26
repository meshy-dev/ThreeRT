// The game's time. The builder rewrites the game's own source, and the parts of three.js that measure game time, to
// use the names in `game` below instead of the browser's (editor/tool/build.ts). three.js's compiler and ThreeRT keep
// the real ones: they have to run on while the game stands still.

import { APART } from "./names.ts";

type Callback = (...args: any[]) => void;
interface Timer { id: number; at: number; fn: Callback; args: unknown[]; every: number }

// Read through Reflect, because the builder also rewrites this file when Vite has merged it with the game.
const real = <T>(name: string): T => Reflect.get(globalThis, name) as T;
const realPerformance = real<Performance>("performance"), RealDate = real<DateConstructor>("Date");
export const realNow = () => realPerformance.now();
export const realTimeout = (fn: Callback, ms: number) => real<typeof setTimeout>("setTimeout")(fn, ms) as unknown as number;
const realFrame = (fn: FrameRequestCallback) => real<typeof requestAnimationFrame>("requestAnimationFrame")(fn);

export class Clock {
  paused = false;
  /** Every frame lasts exactly this many milliseconds, whatever the wall clock says. For tests. */
  step?: number;
  /** Runs instead of the game's callbacks while it is paused, once per real frame. */
  onPausedFrame: () => void = () => {};
  /** Runs before every game frame, and once per real frame when the game waits for something else. Pausing here keeps
   *  the game frame from happening. */
  onFrame: () => void = () => {};
  /** The game's Math.random. */
  random: () => number = Math.random;
  /** How often the game has asked for it. */
  chances = 0;
  /** Game frames so far. */
  frames = 0;

  private offset = 0;
  private frozen = 0;
  private last = 0;
  private interval = 1000 / 60;
  private resuming = false;
  private seen = -1;
  private begun = -1;
  private driving = false;
  private timers = new Map<number, Timer>();
  private queue = new Map<number, FrameRequestCallback>();
  /** Those whose turn it is in this frame. */
  private due = new Map<number, FrameRequestCallback>();
  private next = 1;
  private wake = Infinity;
  private readonly told = new Set<string>();
  private readonly started = RealDate.now() - realNow();

  now(): number {
    if (this.paused || this.resuming || this.step) return this.frozen;
    return realNow() - this.offset;
  }

  pause() {
    if (this.paused) return;
    this.frozen = this.now();
    this.paused = true;
    this.resuming = false;
    this.drive();
  }

  /** The game goes on at the next frame, one ordinary frame after its last one. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.resuming = true;
    this.drive();
  }

  /** Called with the time of every real frame, by whoever gets it first. Returns the game's time of the frame. */
  frame(at: number): number {
    if (at === this.seen) return this.last;
    this.seen = at;
    if (!this.paused) this.begin(at);
    if (this.paused) { this.onPausedFrame(); return this.last; }
    if (this.step) {
      this.frozen += this.step;
      this.resuming = false;
    } else if (this.resuming) {
      const now = Math.max(this.frozen, this.last + this.interval);
      this.offset = at - now;
      this.resuming = false;
    }
    const now = this.step ? this.frozen : at - this.offset;
    if (this.frames && now > this.last) this.interval = Math.min(now - this.last, 34);
    this.last = now;
    this.frames++;
    this.runTimers(now);
    return now;
  }

  // -------------------------------------------------------------------------------------- what the game calls

  private addTimer(fn: Callback, ms: unknown, args: unknown[], repeat: boolean) {
    const delay = Math.max(0, Number(ms) || 0), id = this.next++;
    this.timers.set(id, { id, at: this.now() + delay, fn, args, every: repeat ? Math.max(delay, 1) : 0 });
    this.schedule();
    return id;
  }

  private runTimers(now: number) {
    const due = [...this.timers.values()].filter(t => t.at <= now + 0.5).sort((a, b) => a.at - b.at || a.id - b.id);
    for (const t of due) {
      if (!this.timers.has(t.id)) continue;
      if (t.every) t.at = Math.max(t.at + t.every, now); else this.timers.delete(t.id);
      try { Reflect.apply(t.fn, globalThis, t.args); } catch (e) { console.error(e); }
    }
    this.schedule();
  }

  /** Timers also fire between frames, as they would without this clock. A test's fixed steps run them at the frame. */
  private schedule() {
    if (this.paused || this.resuming || this.step) return;
    let at = Infinity;
    for (const t of this.timers.values()) at = Math.min(at, t.at);
    if (at >= this.wake && this.wake > this.now()) return;
    this.wake = at;
    if (at === Infinity) return;
    realTimeout(() => {
      if (this.wake === at) this.wake = Infinity;
      if (!this.paused && !this.resuming && !this.step) this.runTimers(this.now());
    }, Math.max(0, at - this.now()));
  }

  /** The start of a real frame, whoever hears of it first. */
  private begin(at: number) {
    if (at === this.begun) return;
    this.begun = at;
    // The game's frame comes after this one, whatever goes wrong here.
    try { this.onFrame(); } catch (e) { const text = String((e as Error)?.stack ?? e); if (!this.told.has(text)) { this.told.add(text); console.error("Live edit:", e); } }
  }

  /** Asks for every real frame. The game's own time only moves on when the game waits for a frame, or in frame(). */
  drive() {
    if (this.driving) return;
    this.driving = true;
    realFrame(at => {
      this.driving = false;
      this.drive();
      if (!this.paused && !this.resuming && !this.queue.size) return this.begin(at);
      const now = this.frame(at);
      if (!this.paused) {
        this.due = this.queue;
        this.queue = new Map();
        // One of them can call off another.
        for (const fn of this.due.values()) try { fn(now); } catch (e) { console.error(e); }
      }
    });
  }

  /** Stands in for the browser's functions of the same names in the game's code. */
  readonly game = (() => {
    const clock = this;
    const GameDate = function (this: unknown, ...args: unknown[]) {
      if (!new.target) return new RealDate(GameDate.now()).toString();
      return Reflect.construct(RealDate, args.length ? args : [GameDate.now()], new.target);
    } as unknown as DateConstructor;
    Object.setPrototypeOf(GameDate, RealDate);
    Object.defineProperty(GameDate, "prototype", { value: RealDate.prototype });
    GameDate.now = () => Math.floor(clock.started + clock.now());
    // The browser's own functions and values, such as mark() and memory, answer only to the browser's own object.
    const now = () => clock.now(), performance = new Proxy({} as Performance, {
      get(_, key) {
        if (key === "now") return now;
        if (key === "timeOrigin") return clock.started;
        const value = Reflect.get(realPerformance, key, realPerformance) as unknown;
        return typeof value === "function" ? value.bind(realPerformance) : value;
      },
      // Some games fill in a now() that they think is missing.
      set: (_, key, value) => key === "now" || Reflect.set(realPerformance, key, value, realPerformance),
      has: (_, key) => key in realPerformance,
      getPrototypeOf: () => Object.getPrototypeOf(realPerformance) as object,
    });
    const clear = (id: unknown) => { clock.timers.delete(Number(id)); };
    return {
      performance, Date: GameDate,
      setTimeout: (fn: Callback, ms?: number, ...args: unknown[]) => clock.addTimer(fn, ms, args, false),
      setInterval: (fn: Callback, ms?: number, ...args: unknown[]) => clock.addTimer(fn, ms, args, true),
      clearTimeout: clear, clearInterval: clear,
      requestAnimationFrame(fn: FrameRequestCallback) {
        const id = clock.next++;
        clock.queue.set(id, fn);
        clock.drive();
        return id;
      },
      cancelAnimationFrame: (id: number) => { clock.queue.delete(id); clock.due.delete(id); },
      requestIdleCallback: (fn: Callback) => clock.addTimer(() => fn({ didTimeout: false, timeRemaining: () => 8 }), 1, [], false),
      cancelIdleCallback: clear,
      // three.js draws from the global Math.random for the ids of its objects, so an edit would shift the game's numbers.
      random: () => { clock.chances++; return clock.random(); },
    };
  })();

  /** The timers and the clock as plain numbers, to compare two runs. */
  snapshot() {
    return { now: this.now(), frames: this.frames, timers: [...this.timers.values()].map(t => [t.id, t.at, t.every]), waiting: this.queue.size };
  }
}

/** A game can make a worker from the text of one of its functions, which says `__live` like the rest of its source. */
export function reachWorkers() {
  const Real = globalThis.Blob;
  if (!Real) return;
  globalThis.Blob = new Proxy(Real, { construct(target, [parts, ...rest], made) {
    const ours = Array.isArray(parts) && parts.some(p => typeof p === "string" && p.includes("__live."));
    return Reflect.construct(target, [ours ? [APART, ...parts] : parts, ...rest], made === globalThis.Blob ? target : made);
  } });
}

/** The names the builder replaces. */
export type GameGlobals = keyof Clock["game"];

/** A small seeded generator (mulberry32, public domain). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = a + 0x6d2b79f5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
