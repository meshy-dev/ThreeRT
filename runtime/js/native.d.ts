// The native host API, installed by the Rust runtime as `globalThis.__native` before runtime JS runs.
// Every module owns one namespace (`sys`, `gpu`, `c2d`, `net`).

interface NativeSys {
  /** page time in ms (performance.now()) */
  now(): number;
  /** wake the page at page time `ms` (earliest pending timer); Infinity cancels */
  wakeAt(ms: number): void;
  /** ask for an animation frame (__rt.frame will be called) */
  requestFrame(): void;
  log(level: "log" | "info" | "warn" | "error" | "debug", message: string): void;
  /** load a new page (navigation / reload) */
  navigate(url: string): void;
  /** message to the host shell bridge */
  shell(name: string, ...args: string[]): void;
  closeWindow(): void;
  /** test hook: write a PNG of the next composited frame */
  shot(path: string): void;
  /** test hook: quit the app */
  exit(code?: number): void;
  /** text file shipped next to the bundle, or null */
  resource(name: string): string | null;
  /** fill a typed array with CSPRNG bytes (returns it) */
  randomBytes<T extends ArrayBufferView>(a: T): T;
}

/**
 * The host operating system's own assets and state (runtime/crates/os → runtime/js/os.ts, which
 * wraps it as `ThreeRT.os`). Every call runs on the main thread; the ones that take a callback do
 * their work on a worker thread and call back on the main thread (never if the page went away).
 * JSON strings cross the boundary so a call costs one string, not one JS object per field.
 * Images come back as Canvas 2D image ids (premultiplied RGBA8, the id space of `__native.c2d`):
 * `new ImageBitmap(id, w, h)` adopts one.
 *
 * Icon sources (a string each):
 *   "/abs/path"            the Finder icon of any file, folder or app bundle
 *   "app:<bundle id>"      an installed application's icon
 *   "type:<UTI | ext>"     the icon of a content type ("type:pdf", "type:public.folder")
 *   "symbol:<name>[?color=rrggbb&weight=ultralight|thin|light|regular|medium|semibold|bold|heavy|black]"
 *                          an SF Symbol, filled with the colour (default ffffff), fitted to the cell
 *   "system:<name>"        a platform-neutral name for a well-known shell icon: trash, trash-full,
 *                          folder, home, desktop, documents, downloads, applications, computer,
 *                          network, cloud, alert, info, stop, burn
 *   "cursor:<name>"        the system cursor: arrow, pointing-hand, open-hand, closed-hand, ibeam,
 *                          crosshair, not-allowed
 *   "user:"                the signed-in user's account picture
 */
interface NativeOS {
  /** JSON {platform: "macos"|"linux"|"windows"|..., version: string, providers: string[]} —
   *  providers name the calls below this build implements on this platform */
  info(): string;
  /** installed applications (scanned on a worker thread): cb(JSON AppRecord[]) */
  apps(cb: (json: string) => void): void;
  /** running GUI applications: JSON AppRecord[] (+ pid, active) */
  running(): string;
  /** the Dock's kept applications, in Dock order: JSON AppRecord[] */
  dock(): string;
  /** draw `sources` (JSON string[]) into one image: a grid of `cols` columns of `cell`×`cell` px
   *  cells, row-major, each icon fitted and centred in its cell. cb(imageId, width, height,
   *  missingJson) — `missing` lists the indices that could not be drawn (their cells stay clear);
   *  imageId 0 if nothing could be allocated */
  icons(sources: string, cell: number, cols: number, cb: (id: number, w: number, h: number, missing: string) => void): void;
  /** decode an image file (every system codec: HEIC, ICNS, PNG, JPEG, TIFF, ...) with its longest
   *  side at most `maxSize` px: cb(imageId, width, height), id 0 on failure */
  image(path: string, maxSize: number, cb: (id: number, w: number, h: number) => void): void;
  /** desktop picture of screen `index` (0 = main): JSON {path: string|null, fill: [r,g,b]|null} or null */
  wallpaper(index: number): string | null;
  /** JSON {dark, accent: [r,g,b], highlight: [r,g,b], reduceMotion, reduceTransparency, increaseContrast}
   *  (colours sRGB 0..1) */
  appearance(): string;
  /** JSON [{x, y, width, height, scale, maxFps, edr, name, safeTop}], main screen first; points,
   *  origin at the main screen's top-left, y down; edr = max extended-dynamic-range headroom (1 = SDR);
   *  safeTop = height of the camera housing (notch) area, 0 without one */
  screens(): string;
  /** on-screen windows front to back, this process excluded: JSON [{id, pid, app, bundleId, title, x,
   *  y, width, height, layer}] (same coordinates as screens(); titles are "" without Screen Recording) */
  windows(): string;
  /** may this app capture the screen? With `prompt`, ask the user (the system dialog, once) when it
   *  may not; never prompts otherwise */
  captureAccess?(prompt: boolean): boolean;
  /** a still of "screen:<index>" (this app's own windows left out) or "window:<id>", longest side
   *  <= maxSize: cb(imageId, w, h), id 0 without access or on failure (never prompts) */
  capture?(source: string, maxSize: number, cb: (id: number, w: number, h: number) => void): void;
  /** the system's preview of a file (a PDF's first page, an image, a video frame...), `size` px:
   *  cb(imageId, w, h), id 0 on failure */
  thumbnail?(path: string, size: number, cb: (id: number, w: number, h: number) => void): void;
  /** seconds since the last keyboard, mouse or trackpad input anywhere in the session */
  idleSeconds(): number;
  /** JSON {battery: 0..1 | null (no battery), charging, lowPower, thermal: 0 nominal .. 3 critical} */
  power(): string;
  /** JSON string[]: the system's alert sound names ("Glass"), then its interface sounds as
   *  "<group>/<name>" ("finder/empty trash") */
  sounds(): string;
  /** play a system sound by name, or an audio file by absolute path (volume 0..1; overlapping
   *  plays allowed); false if unknown */
  playSound(name: string, volume: number): boolean;
  /** JSON [{name, path, kind: "file"|"dir"|"app", ext}] — the visible items of the user's Desktop folder */
  desktopItems(): string;
  /** JSON {name, fullName} of the signed-in user */
  user(): string;
}

/** One application, as `__native.os` reports it. `id` is the bundle id when there is one, else the path. */
interface NativeAppRecord {
  id: string;
  name: string;
  path: string;
  bundleId: string | null;
  version: string | null;
  /** the app's declared category ("public.app-category.developer-tools"), null if none */
  category: string | null;
  /** shipped with the OS (/System/Applications, /System/Library/CoreServices, ...) */
  system: boolean;
  pid?: number;
  active?: boolean;
}

interface NativeHost {
  sys: NativeSys;
  /** WebGPU over wgpu (webgpu/, webgpu/js/webgpu.ts); absent without a GPU device */
  gpu?: any;
  /** Canvas 2D + image decoding/encoding (runtime/crates/canvas2d, runtime/js/canvas2d.ts) */
  c2d?: any;
  /** fetch / WebSocket / storage / clipboard / audio (runtime/crates/net, runtime/js/net.ts) */
  net?: any;
  /** the OS's own assets: app icons, wallpaper, appearance, screens, windows, sounds (runtime/crates/os) */
  os?: NativeOS;
}

declare var __native: NativeHost;

/** Boot parameters from the host. */
declare var __boot: {
  url: string; width: number; height: number; dpr: number; lang: string; title: string;
  /** "ios" | "android" | "macos" | "linux" … (navigator.platform / userAgent); default macOS */
  platform?: string;
  /** a touch screen: Touch Events, `(pointer: coarse)`, navigator.maxTouchPoints */
  touch?: boolean;
  /** the OS version for the user agent ("18.2", "14") */
  osVersion?: string;
  /** the page's origin is served from the app's own files (`sys.readFile`) */
  local?: boolean;
  /** the device's safe area in CSS px (notch, home indicator) */
  safeArea?: { top: number; right: number; bottom: number; left: number };
};

/** Entry points the host calls (defined by runtime/index.ts). */
interface RuntimeEntry {
  boot(): void;
  timers(now: number): void;
  frame(now: number): void;
  /** animation-frame callbacks waiting; 0 → a frame would draw nothing (hosts may skip it) */
  pendingFrames(): number;
  windowEvent(name: string, ...data: number[]): void;
  unload(): void;
  /** UI engine → DOM events (see runtime/dom/events) */
  [key: string]: any;
}
declare var __rt: RuntimeEntry;
