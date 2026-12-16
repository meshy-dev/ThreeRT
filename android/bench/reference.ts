// Stock three.js in Android WebView. Injected before the title and its controller adapter.
// A JS frame callback alone is not a rendered frame. Count only intervals between on-screen
// GL drawing or queue submissions targeting an acquired WebGPU canvas texture.
import { seedRandom } from "./seed.ts";
import { pinViewport } from "./viewport.ts";
import type { Scheme, TitleInput } from "../catalog/capabilities.ts";
import type { TrialStatus } from "../catalog/trial.ts";

interface Host {
  __boot: {
    game: { slug: string; roomRequired?: boolean; input?: TitleInput };
    input?: { scheme?: Scheme; mode?: Scheme };
    resolution: number; benchmark: boolean; seed: number; warmup: number; duration: number; fixed?: boolean;
    diagnostic?: boolean; probe?: string;
  };
  __referenceViewport?(renderer: any): void;
  __startTrial?(): TrialStatus;
  __stopTrial?(): void;
  __trial?: Partial<TrialStatus>;
  GPUCanvasContext?: { prototype: object };
  GPURenderPassEncoder?: { prototype: object };
  GPUQueue?: { prototype: object };
}

const host = globalThis as unknown as Host;
const boot = host.__boot;
const trace = console.log.bind(console);
const emit = (type: string, fields: Record<string, unknown> = {}) => trace("TRT:" + JSON.stringify({ type, ...fields }));
const now = performance.now.bind(performance);
const begin = now();
const dpr = boot.resolution / 540;
Object.defineProperty(window, "devicePixelRatio", { value: dpr, configurable: true });
if (boot.benchmark) seedRandom(boot.seed);

// A connected controller can make WebView advertise a fine pointer. The
// handheld host routes the controller itself and exposes a touch screen.
// Match that input profile before the two titles select a desktop or touch
// HUD. Keep browser queries for size, color, motion and other features intact.
import { pagePointer } from "../catalog/capabilities.ts";
const referenceScheme = boot.input?.scheme ?? (boot.input?.mode === "touch" ? "touch" : "gamepad");
if (pagePointer(boot.game?.input, referenceScheme) === "coarse" && window.matchMedia) {
  const media = window.matchMedia.bind(window);
  const before = media("(hover: none) and (pointer: coarse)").matches;
  const input = /^\(\s*(?:any-)?(pointer|hover)\s*:\s*(\w+)\s*\)$/i;
  window.matchMedia = query => {
    const answer = media(query);
    const conditions = String(query).toLowerCase().split(/\s+and\s+/).map(s => input.exec(s.trim()));
    if (conditions.every(c => c !== null)) {
      const matches = conditions.every(c => c[2] === (c[1] === "pointer" ? "coarse" : "none"));
      Object.defineProperty(answer, "matches", { value: matches, configurable: true });
    }
    return answer;
  };
  // Do not expose browser gamepads in addition to the host's normalized
  // input. A single trigger press must only take effect once.
  if (window.navigator) {
    Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
    Object.defineProperty(navigator, "getGamepads", { value: () => [], configurable: true });
  }
  emit("status", { message: "Handheld touch controls", previouslyTouch: before });
}

let glDraws = 0, gpuDraws = 0, submits = 0;
let glTarget: HTMLCanvasElement | undefined;
let gpuAcquired: HTMLCanvasElement | undefined;
let gpuTarget: HTMLCanvasElement | undefined;
let glVersion = "";
const framebuffer = new WeakSet<object>();
const restore: Array<() => void> = [];
const contexts = new Map<HTMLCanvasElement, WebGLRenderingContext>();
let renderer: any, diagnosticCount = 0, checkedStall = false, observed = 0, glTotal = 0, submitTotal = 0;
let blits = 0, glMethods = 0;

// Developer-only, unscored runs. "gl" observes WebGL calls and the statuses
// the caller already asks for. "gl-sync" also waits for program links and a
// bounded set of draws to help localize asynchronous driver failures.
const probe = boot.diagnostic && (boot.probe === "gl" || boot.probe === "gl-sync") ? boot.probe : "";

function traceContext(gl: WebGLRenderingContext, id: number) {
  const sync = probe === "gl-sync";
  const log = (event: string, fields: Record<string, unknown> = {}) =>
    emit("status", { message: "GL " + event, id, probe, ms: Math.round(now() - begin), ...fields });
  const capabilities = gl.getSupportedExtensions() ?? [];
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const gpu = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  log("context", { gpu: String(gpu).slice(0, 124), version: gl.getParameter(gl.VERSION),
    parallel: capabilities.includes("KHR_parallel_shader_compile") });
  const a = gl.getContextAttributes();
  log("limits", { aa:a?.antialias, alpha:a?.alpha, power:a?.powerPreference, preserve:a?.preserveDrawingBuffer,
    texture:gl.getParameter(gl.MAX_TEXTURE_SIZE), samples: "MAX_SAMPLES" in gl ? gl.getParameter(Number(gl.MAX_SAMPLES)) : 0,
    varyings:gl.getParameter(gl.MAX_VARYING_VECTORS), vertex:gl.getParameter(gl.MAX_VERTEX_UNIFORM_VECTORS),
    fragment:gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS) });

  // Wrap the instance, keeping the exact arguments and return values. Read
  // neither shader text nor texture/buffer contents, only lengths and enums.
  let inspectionFailed = false;
  function tap(obj: any, name: string, inspect: (args: IArguments, result: any) => void) {
    const original = obj[name];
    if (typeof original !== "function") return;
    const descriptor = Object.getOwnPropertyDescriptor(obj,name);
    function call(this: object) {
      const result = Reflect.apply(original, this, arguments);
      if (!stopped) {
        try { inspect(arguments, result); }
        catch {
          if (!inspectionFailed) log("inspection failed", { call:name });
          inspectionFailed = true;
        }
      }
      return result;
    }
    Object.defineProperty(obj,name,{value:call,configurable:true,writable:true});
    restore.push(() => {
      if (obj[name] !== call) return;
      if (descriptor) Object.defineProperty(obj,name,descriptor);
      else delete obj[name];
    });
  }

  let programs = 0, shaders = 0, draws = 0, errors = 0, failures = 0, explicit = false;
  let lost = false, program = 0, allocation = "", largest = 0, bufferBytes = 0;
  const stages = new WeakMap<object, {type: number; size: number}>();
  const ids = new WeakMap<object, number>();
  const sizes = new WeakMap<object, number[]>();
  const seen = new WeakSet<object>();
  const used = new Set<number>();
  const tail: string[] = [];
  function checkpoint(label: string) {
    if (lost) return;
    tail.push(label);
    if (tail.length > 5) tail.shift();
    if (gl.isContextLost()) {
      lost = true;
      log("first observed loss", { label, program, draws, explicit, allocation, tail });
    }
  }
  function failure(stage: string, key: object, status: unknown) {
    if (status || !key || seen.has(key)) return;
    seen.add(key);
    if (++failures <= 3) {
      log("failed " + stage, { program:ids.get(key), sizes:sizes.get(key), shader:stages.get(key),
        lost:gl.isContextLost(), draws, tail });
    }
  }
  const tracked = new WeakSet<object>();
  tap(gl, "getExtension", (args, ext) => {
    if (ext && String(args[0]).toLowerCase() === "webgl_lose_context" && !tracked.has(ext)) {
      tracked.add(ext);
      tap(ext,"loseContext",() => {
        explicit = true;
        log("application requested loss", { draws, program });
      });
    }
  });
  tap(gl, "createShader", (args, shader) => {
    shaders++;
    if (shader) stages.set(shader,{type:args[0],size:0});
    else checkpoint("createShader");
  });
  tap(gl, "shaderSource", args => {
    const s = stages.get(args[0]);
    if (s) s.size = args[1]?.length ?? 0;
  });
  tap(gl, "compileShader", args => {
    checkpoint("compile " + shaders);
    if (sync && !lost) failure("compile",args[0],gl.getShaderParameter(args[0],gl.COMPILE_STATUS));
  });
  tap(gl, "getShaderParameter", (args, value) => {
    if (args[1] === gl.COMPILE_STATUS) failure("compile",args[0],value);
  });
  tap(gl, "attachShader", args => {
    if (!args[0]) return;
    const pair = sizes.get(args[0]) ?? [0,0];
    const shader = stages.get(args[1]);
    if (shader) pair[shader.type === gl.VERTEX_SHADER ? 0 : 1] = shader.size;
    sizes.set(args[0],pair);
  });
  tap(gl, "linkProgram", args => {
    const p = args[0];
    if (!p) return;
    ids.set(p,++programs);
    if (sync && !lost) failure("link",p,gl.getProgramParameter(p, gl.LINK_STATUS));
    checkpoint("link " + programs);
    if (programs <= 4 || programs % 25 === 0 && programs <= 150)
      log("link", { program:programs,sizes:sizes.get(p),draws,lost,allocation });
  });
  tap(gl, "getProgramParameter", (args, value) => {
    if (args[1] === gl.LINK_STATUS) failure("link",args[0],value);
  });
  tap(gl, "useProgram", args => { program = ids.get(args[0]) ?? 0; });
  tap(gl, "getError", (_, value) => {
    if (value && ++errors <= 3) log("guest error", { code:value, draws, program, lost:gl.isContextLost() });
  });
  tap(gl, "bufferData", args => {
    const bytes = typeof args[1] === "number" ? args[1] : args[1]?.byteLength ?? 0;
    bufferBytes += bytes;
    if (bytes >= 1024 * 1024) checkpoint("buffer " + bytes);
  });
  for (const fn of ["texStorage2D","texImage2D","renderbufferStorage","renderbufferStorageMultisample"]) {
    tap(gl,fn,args => {
      const offset = fn === "renderbufferStorage" ? 2 : 3;
      const w = args[offset], h = args[offset+1];
      if (!Number.isFinite(w) || !Number.isFinite(h) || (fn === "texImage2D" && args.length < 9)) return;
      allocation = fn + " " + w + "x" + h + " fmt " + args[offset-1];
      largest = Math.max(largest,w*h);
      checkpoint(allocation);
    });
  }
  for (const fn of ["drawArrays","drawElements","drawArraysInstanced","drawElementsInstanced","blitFramebuffer"]) {
    tap(gl,fn,() => {
      draws++;
      if (lost) return;
      if (sync && (draws <= 96 || !used.has(program))) gl.finish();
      used.add(program);
      checkpoint("draw " + draws + " p" + program);
    });
  }
  restore.push(() => {
    log("summary", { lost:gl.isContextLost(), explicit, draws, shaders, programs, failures, errors, largest, bufferBytes });
    log("last commands", { tail });
  });
}

// Never query the driver or serialize diagnostic data in draw calls. A failed
// run should distinguish lost contexts, offscreen-only work and stalled JS.
function diagnostic(message: string) {
  const canvas = renderer?.domElement ?? contexts.keys().next().value ?? document.querySelector?.("canvas");
  const gl = canvas && contexts.get(canvas);
  const render = renderer?.info?.render;
  emit("status", {
    message: message.slice(0, 110), canvas: canvas && [canvas.width, canvas.height, canvas.isConnected],
    lost: gl?.isContextLost?.(), fbo: gl && framebuffer.has(gl), glMethods,
    raf: observed, glDraws: glTotal, blits, submits: submitTotal,
    threeDraws: render?.calls ?? render?.drawCalls, hidden: document.hidden,
  });
}

host.__referenceViewport = (value: any) => {
  renderer = value;
  pinViewport(value, boot);
};

function listen(target: EventTarget, type: string, fn: (e: any) => void) {
  if (!target?.addEventListener) return;
  target.addEventListener(type, fn);
  restore.push(() => target.removeEventListener(type, fn));
}
listen(window, "error", e => {
  if (e.message && diagnosticCount++ < 3) diagnostic("JS error " + e.message);
});
listen(window, "unhandledrejection", e => {
  if (diagnosticCount++ < 3) diagnostic("Rejected promise " + String(e.reason));
});

const prototype = window.HTMLCanvasElement?.prototype;
if (prototype && Object.getOwnPropertyDescriptor(prototype, "getContext")?.writable) {
  const get = prototype.getContext;
  function capture(this: HTMLCanvasElement, kind: string) {
    const result = Reflect.apply(get, this, arguments);
    if ((kind === "webgl2" || kind === "webgl") && !contexts.has(this)) {
      if (result) {
        contexts.set(this, result);
        // A context can be lost before the renderer attaches its canvas or
        // before the trial starts. A later restore cannot rescue that sample.
        const lost = (e?: WebGLContextEvent) => {
          diagnostic("WebGL context lost " + (e?.statusMessage ?? ""));
          finish("WebGL context lost during " + (activeAt < 0 ? "startup" : "gameplay"));
        };
        listen(this, "webglcontextlost", lost);
        if (result.isContextLost?.()) {
          lost();
          return result;
        }
        if (probe) {
          try { traceContext(result,contexts.size); }
          catch (e) { emit("status", { message:"GL probe unavailable", reason:String(e).slice(0,120) }); }
        }
      }
      if (contexts.size <= 2 && diagnosticCount++ < 3) diagnostic(kind + (result ? " context created" : " unavailable"));
    }
    return result;
  }
  Object.defineProperty(prototype, "getContext", { ...Object.getOwnPropertyDescriptor(prototype, "getContext"), value: capture });
  restore.push(() => { if (prototype.getContext === capture) prototype.getContext = get; });
}

// Preserve receiver, return value and exceptions. Keep expensive calls like getParameter,
// readPixels, console logging and performance.now outside the individual draw calls.
function watch(prototype: object | undefined, name: string, observed: (this: any, a?: any, b?: any) => void) {
  if (!prototype) return;
  const method = Object.getOwnPropertyDescriptor(prototype, name);
  if (!method?.writable || typeof method.value !== "function") return;
  const original = method.value;
  function measured(this: object) {
    const result = Reflect.apply(original, this, arguments);
    if (name !== "blitFramebuffer" || (arguments[8] & 0x4000)) observed.call(this, arguments[0], arguments[1]);
    return result;
  }
  Object.defineProperty(prototype, name, { ...method, value: measured });
  restore.push(() => {
    if (Reflect.get(prototype, name) === measured) Object.defineProperty(prototype, name, method);
  });
  return true;
}

function canvasOnPage(canvas: HTMLCanvasElement | OffscreenCanvas): canvas is HTMLCanvasElement {
  return canvas instanceof HTMLCanvasElement && canvas.isConnected && canvas.width > 0 && canvas.height > 0;
}

for (const [name, context] of [
  ["WebGL2", window.WebGL2RenderingContext],
  ["WebGL", window.WebGLRenderingContext],
] as const) {
  watch(context?.prototype, "bindFramebuffer", function (target, fbo) {
    // READ_FRAMEBUFFER affects readback but does not change the destination of draws.
    if (target === 0x8ca8) return;
    if (fbo) framebuffer.add(this);
    else framebuffer.delete(this);
  });
  function drawn(this: WebGLRenderingContext) {
    glDraws++;
    if (!glTarget && !framebuffer.has(this) && canvasOnPage(this.canvas)) {
      glTarget = this.canvas;
      glVersion = name;
    }
  }
  for (const fn of ["drawElements", "drawArrays", "drawElementsInstanced", "drawArraysInstanced"]) {
    if (watch(context?.prototype, fn, drawn)) glMethods++;
  }
  // An offscreen pass may present via a color blit with no on-screen draw call.
  if (name === "WebGL2") watch(context?.prototype, "blitFramebuffer", function () {
    blits++;
    if (!glTarget && !framebuffer.has(this) && canvasOnPage(this.canvas)) {
      glTarget = this.canvas;
      glVersion = name;
    }
  });
}

watch(host.GPUCanvasContext?.prototype, "getCurrentTexture", function () {
  if (canvasOnPage(this.canvas)) gpuAcquired = this.canvas;
});
watch(host.GPUQueue?.prototype, "submit", function () {
  submits++;
  if (gpuAcquired) gpuTarget = gpuAcquired;
});
for (const fn of ["draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]) {
  watch(host.GPURenderPassEncoder?.prototype, fn, () => { gpuDraws++; });
}

let phase = "", reason = "";
let startup = -1, activeAt = -1, first = -1, previous = -1;
let width = 0, height = 0, changedSize = false, backend = "";
let intervals = 0, lastDraw = begin;
let rows: number[][] = [];
let stopped = false;

function finish(error?: string) {
  if (stopped) return;
  stopped = true;
  // Loss events are queued by the browser. Check once before accepting the
  // final frame, even if the event hasn't been delivered yet.
  if (!error && boot.benchmark) {
    for (const gl of contexts.values()) if (gl.isContextLost?.()) {
      error = "WebGL context lost during gameplay";
      break;
    }
  }
  for (const remove of restore) remove();
  const rounds = host.__trial?.rounds;
  host.__stopTrial?.();
  if (probe && !error) error = "Diagnostic " + probe + " completed without scoring";
  if (error) emit("error", { message: error });
  else if (boot.benchmark) {
    emit("result", {
      rows, startup, backend, width, height, changedSize, intervals,
      duration: previous - first, rounds, reason, dpr: devicePixelRatio, cssWidth: innerWidth, cssHeight: innerHeight,
    });
  }
}

function observe(t: number) {
  if (stopped) return;
  observed++;
  glTotal += glDraws;
  submitTotal += submits;
  const target = gpuTarget ?? glTarget;
  const draws = gpuTarget ? gpuDraws : glDraws;
  const id = gpuTarget ? "WebGPU" : glVersion;
  const submissions = gpuTarget ? submits : 0;
  glTarget = gpuTarget = gpuAcquired = undefined;
  glDraws = gpuDraws = submits = 0;
  const clock = now();
  if (target) {
    checkedStall = false;
    lastDraw = clock;
    if (startup < 0) {
      startup = Math.round(clock - begin);
      emit("drew", { startup, backend: id, width: target.width, height: target.height });
      if (!boot.benchmark) return finish();
    }
  }
  const trial = host.__trial;
  if (trial && (phase !== (trial.phase ?? "") || reason !== (trial.reason ?? ""))) {
    phase = trial.phase ?? "";
    reason = trial.reason ?? "";
    emit("trial", { phase, reason });
    if (phase === "active" && activeAt < 0) activeAt = clock;
    if (phase === "unavailable" || phase === "ended") return finish(reason || "Trial stopped");
  }
  if (activeAt < 0 && clock - begin > 140000) return finish("No confirmed gameplay");
  if (activeAt >= 0 && clock - Math.max(activeAt, lastDraw) > 2500 && !checkedStall) {
    checkedStall = true;
    diagnostic("No canvas frames for 2.5s");
  }
  if (activeAt >= 0 && clock - Math.max(activeAt, lastDraw) > 15000) {
    diagnostic("No canvas frames for 15s");
    return finish("No canvas frames during gameplay");
  }
  if (target && activeAt >= 0 && t >= activeAt + boot.warmup) {
    if (first < 0) {
      first = previous = t;
      backend = id;
      width = target.width;
      height = target.height;
    } else if (t > previous) {
      if (id !== backend) return finish("Renderer changed during the run");
      if (width !== target.width || height !== target.height) changedSize = true;
      // Same 10-column shape as the native host. Unmeasured native-only counters stay zero.
      rows.push([Math.round((t - previous) * 1e6), 0, 0, 0, 0, draws, 0, 0, submissions, 0]);
      previous = t;
      intervals++;
      if (t - first >= boot.duration || intervals >= 10000) return finish();
      if (rows.length === 12) {
        if (!probe) emit("frames", { rows });
        rows = [];
      }
    }
  }
  requestAnimationFrame(observe);
}

function start() {
  if (stopped || !boot.benchmark || boot.game.slug === "showcase") return;
  if (boot.game.roomRequired) return finish("A two-player room cannot run an isolated trial");
  if (!host.__startTrial) return finish("No gamepad trial adapter");
  host.__startTrial();
}

document.addEventListener("DOMContentLoaded", start, { once: true });
document.addEventListener("visibilitychange", () => {
  if (document.hidden && activeAt >= 0) finish("WebView hidden during the run");
});
requestAnimationFrame(observe);
