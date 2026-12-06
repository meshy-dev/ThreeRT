/// <reference path="./native.d.ts" />
// `ThreeRT.os`: the host operating system's own assets — installed applications and their icons,
// file-type, shell and cursor icons, SF Symbols, the desktop picture, accent colour and appearance,
// screens, the window layout, idle time, power state, system sounds, Desktop items and the user's
// account picture — as one platform-neutral API for scenes.
//
// The native side is `__native.os` (runtime/crates/os). A host that does not link it (the web, an
// Electron baseline) still gets `ThreeRT.os`, with only what a page can know by itself (appearance
// from matchMedia, the screen, emoji) and an empty `providers` set: apps ask `ThreeRT.os.has("icons")`
// instead of checking the platform.
//
// Images arrive as `ImageBitmap`s (premultiplied RGBA8 in the Canvas 2D image registry), which
// three.js uploads like any other: `new THREE.Texture(bitmap)`. Many icons at once come as one
// atlas image plus a cell → UV map, so a scene of hundreds of icons is one texture and one draw.

/** A provider is named after the call it enables (`ThreeRT.os.has("icons")` → iconAtlas / icon). */
/** The DOM's `ImageBitmap` where the DOM library is in scope (pages, three.js), else its shape:
 *  this module also compiles in ES-only projects (tools, consoles). */
export type OSImage = typeof globalThis extends { ImageBitmap: { prototype: infer T } }
  ? T
  : { readonly width: number; readonly height: number; close(): void };

export type OSProvider =
  | "apps" | "running" | "dock" | "icons" | "image" | "wallpaper" | "appearance" | "screens"
  | "windows" | "idleSeconds" | "power" | "sounds" | "playSound" | "desktopItems" | "user" | "emoji"
  | "capture" | "thumbnail" | (string & {});

export interface OSApp {
  /** bundle id when there is one, else the path */
  id: string;
  name: string;
  path: string;
  bundleId: string | null;
  version: string | null;
  /** declared category, e.g. "public.app-category.developer-tools" (null if none) */
  category: string | null;
  /** shipped with the OS */
  system: boolean;
  pid?: number;
  active?: boolean;
}

export interface OSAppearance {
  dark: boolean;
  /** sRGB 0..1 */
  accent: [number, number, number];
  highlight: [number, number, number];
  reduceMotion: boolean;
  reduceTransparency: boolean;
  increaseContrast: boolean;
}

export interface OSScreen {
  /** points; origin at the main screen's top-left, y down */
  x: number; y: number; width: number; height: number;
  scale: number;
  maxFps: number;
  /** extended-dynamic-range headroom (1 = SDR only) */
  edr: number;
  name: string;
  /** camera housing (notch) height in points, 0 without one */
  safeTop: number;
}

export interface OSWindow {
  /** the window server's id ("window:<id>" captures it) */
  id: number;
  pid: number;
  app: string;
  bundleId: string | null;
  /** "" unless the app may record the screen */
  title: string;
  x: number; y: number; width: number; height: number;
  layer: number;
}

export interface OSPower {
  /** 0..1, null without a battery */
  battery: number | null;
  charging: boolean;
  lowPower: boolean;
  /** 0 nominal, 1 fair, 2 serious, 3 critical */
  thermal: number;
}

export interface OSDesktopItem { name: string; path: string; kind: "file" | "dir" | "app"; ext: string }

export interface OSWallpaper {
  path: string | null;
  /** the fill colour around a picture that does not cover the screen (sRGB 0..1) */
  fill: [number, number, number] | null;
  /** the picture, downscaled to `maxSize`; null when it could not be read */
  image: OSImage | null;
}

export interface IconAtlas {
  image: OSImage;
  /** cell side in px */
  cell: number;
  cols: number;
  rows: number;
  count: number;
  /** indices whose source could not be drawn (their cells are transparent) */
  missing: ReadonlySet<number>;
  /** UV rectangle of icon `i`: [u0, v0, u1, v1], origin top-left (flip v for flipY textures) */
  uv(i: number): [number, number, number, number];
}

export interface OSAssets {
  readonly platform: string;
  readonly version: string;
  readonly providers: ReadonlySet<OSProvider>;
  has(provider: OSProvider): boolean;
  /** installed applications, sorted by name (scanned once, then cached; `refresh` rescans) */
  apps(options?: { includeSystem?: boolean; refresh?: boolean }): Promise<OSApp[]>;
  running(): OSApp[];
  /** the Dock's kept applications, in Dock order */
  dock(): OSApp[];
  /** one icon (see the source grammar in runtime/js/native.d.ts): an app, a path, a type, a symbol... */
  icon(source: string | OSApp, options?: { size?: number }): Promise<OSImage>;
  /** many icons as one image: cells of `size` px, `cols` per row */
  iconAtlas(sources: readonly (string | OSApp)[], options?: { size?: number; cols?: number }): Promise<IconAtlas>;
  /** decode an image file with every codec the OS has (HEIC, ICNS, ...), longest side <= maxSize */
  image(path: string, options?: { maxSize?: number }): Promise<OSImage>;
  wallpaper(options?: { screen?: number; maxSize?: number }): Promise<OSWallpaper | null>;
  appearance(): OSAppearance;
  screens(): OSScreen[];
  windows(): OSWindow[];
  /** seconds since the last keyboard / mouse input anywhere (0 when unknown) */
  idleSeconds(): number;
  power(): OSPower;
  sounds(): string[];
  playSound(name: string, options?: { volume?: number }): boolean;
  desktopItems(): OSDesktopItem[];
  user(): { name: string; fullName: string };
  /** may this app capture the screen? `prompt: true` shows the system's permission dialog (once) */
  captureAccess(options?: { prompt?: boolean }): boolean;
  /** a still of a screen (default the main one; this app's windows left out) or of one window;
   *  null without permission (never prompts: ask with captureAccess first) */
  capture(source?: number | OSWindow | string, options?: { maxSize?: number }): Promise<OSImage | null>;
  /** the system's preview of a file: a PDF's first page, an image, a video frame... */
  thumbnail(path: string, options?: { size?: number }): Promise<OSImage>;
  /** an emoji (or any text) drawn with the system's colour-emoji font */
  emoji(text: string, options?: { size?: number }): Promise<OSImage>;
  /** call `fn` with a fresh value whenever `read()` changes (polled; stop with the returned function) */
  watch<T>(read: () => T, fn: (value: T) => void, intervalMs?: number): () => void;
}

const DEFAULT_APPEARANCE: OSAppearance = {
  dark: false, accent: [0, 0.48, 1], highlight: [0.7, 0.84, 1], reduceMotion: false, reduceTransparency: false, increaseContrast: false,
};

function parse<T>(s: string | null | undefined, fallback: T): T {
  if (s == null) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

function sourceOf(s: string | OSApp): string {
  if (typeof s === "string") return s;
  return s.bundleId ? `app:${s.bundleId}` : s.path;
}

function bitmap(id: number, w: number, h: number): OSImage {
  const IB = (globalThis as any).ImageBitmap;
  return new IB(id, w, h) as OSImage;
}

function unavailable(what: string, platform: string): Error {
  const e = new Error(`ThreeRT.os.${what} is not available on ${platform}`);
  e.name = "NotSupportedError";
  return e;
}

export function createOS(native: NativeOS | undefined): OSAssets {
  const info = parse<{ platform: string; version: string; providers: string[] }>(native?.info(), { platform: "web", version: "", providers: [] });
  const providers = new Set<OSProvider>(info.providers);
  if (typeof (globalThis as any).OffscreenCanvas === "function") providers.add("emoji");
  const has = (p: OSProvider) => providers.has(p);
  let appsCache: Promise<OSApp[]> | null = null;

  const need = (p: OSProvider, what = p) => {
    if (!native || !has(p)) throw unavailable(what, info.platform);
    return native;
  };

  const os: OSAssets = {
    platform: info.platform,
    version: info.version,
    providers,
    has,

    apps(options = {}) {
      if (!native || !has("apps")) return Promise.resolve([]);
      if (!appsCache || options.refresh) {
        appsCache = new Promise<OSApp[]>((resolve) => {
          native.apps((json) => {
            const list = parse<OSApp[]>(json, []);
            list.sort((a, b) => a.name.localeCompare(b.name));
            resolve(list);
          });
        });
      }
      return appsCache.then((all) => (options.includeSystem === false ? all.filter((a) => !a.system) : all.slice()));
    },
    running: () => (native && has("running") ? parse<OSApp[]>(native.running(), []) : []),
    dock: () => (native && has("dock") ? parse<OSApp[]>(native.dock(), []) : []),

    icon(source, options = {}) {
      return os.iconAtlas([source], { size: options.size, cols: 1 }).then((a) => {
        if (a.missing.has(0)) { a.image.close(); throw new Error(`ThreeRT.os.icon: no icon for ${sourceOf(source)}`); }
        return a.image;
      });
    },

    iconAtlas(sources, options = {}) {
      return new Promise<IconAtlas>((resolve, reject) => {
        try {
          const n = need("icons", "iconAtlas");
          const size = Math.max(8, Math.min(1024, Math.round(options.size ?? 128)));
          const count = sources.length;
          if (!count) throw new RangeError("ThreeRT.os.iconAtlas: no sources");
          // square-ish, at most 8192 px wide
          const maxCols = Math.max(1, Math.floor(8192 / size));
          const cols = Math.max(1, Math.min(maxCols, options.cols ?? Math.ceil(Math.sqrt(count)), count));
          const rows = Math.ceil(count / cols);
          n.icons(JSON.stringify(sources.map(sourceOf)), size, cols, (id, w, h, missingJson) => {
            if (!id) { reject(new Error("ThreeRT.os.iconAtlas: could not allocate the atlas")); return; }
            const missing = new Set(parse<number[]>(missingJson, []));
            const image = bitmap(id, w, h);
            resolve({
              image, cell: size, cols, rows, count, missing,
              uv(i: number) {
                const cx = i % cols, cy = Math.floor(i / cols);
                return [(cx * size) / w, (cy * size) / h, ((cx + 1) * size) / w, ((cy + 1) * size) / h];
              },
            });
          });
        } catch (e) { reject(e); }
      });
    },

    image(path, options = {}) {
      return new Promise<OSImage>((resolve, reject) => {
        try {
          need("image").image(path, Math.max(1, Math.round(options.maxSize ?? 4096)), (id, w, h) => {
            if (id) resolve(bitmap(id, w, h));
            else reject(new Error(`ThreeRT.os.image: could not read ${path}`));
          });
        } catch (e) { reject(e); }
      });
    },

    async wallpaper(options = {}) {
      if (!native || !has("wallpaper")) return null;
      const w = parse<{ path: string | null; fill: [number, number, number] | null } | null>(native.wallpaper(options.screen ?? 0), null);
      if (!w) return null;
      let image: OSImage | null = null;
      if (w.path && has("image")) image = await os.image(w.path, { maxSize: options.maxSize ?? 2048 }).catch(() => null);
      return { path: w.path, fill: w.fill, image };
    },

    appearance() {
      if (native && has("appearance")) return { ...DEFAULT_APPEARANCE, ...parse<Partial<OSAppearance>>(native.appearance(), {}) };
      const mm = (q: string) => { try { return !!(globalThis as any).matchMedia?.(q)?.matches; } catch { return false; } };
      return { ...DEFAULT_APPEARANCE, dark: mm("(prefers-color-scheme: dark)"), reduceMotion: mm("(prefers-reduced-motion: reduce)") };
    },

    screens() {
      if (native && has("screens")) return parse<OSScreen[]>(native.screens(), []);
      const s = (globalThis as any).screen;
      return s ? [{ x: 0, y: 0, width: s.width, height: s.height, scale: (globalThis as any).devicePixelRatio ?? 1, maxFps: 60, edr: 1, name: "", safeTop: 0 }] : [];
    },
    windows: () => (native && has("windows") ? parse<OSWindow[]>(native.windows(), []) : []),
    idleSeconds: () => (native && has("idleSeconds") ? native.idleSeconds() : 0),
    power: () => ({ battery: null, charging: false, lowPower: false, thermal: 0, ...(native && has("power") ? parse<Partial<OSPower>>(native.power(), {}) : {}) }),
    sounds: () => (native && has("sounds") ? parse<string[]>(native.sounds(), []) : []),
    playSound: (name, options = {}) => (native && has("playSound") ? native.playSound(name, Math.max(0, Math.min(1, options.volume ?? 1))) : false),
    desktopItems: () => (native && has("desktopItems") ? parse<OSDesktopItem[]>(native.desktopItems(), []) : []),
    user: () => (native && has("user") ? parse(native.user(), { name: "", fullName: "" }) : { name: "", fullName: "" }),

    captureAccess(options = {}) {
      return !!(native?.captureAccess && has("capture") && native.captureAccess(!!options.prompt));
    },
    capture(source = 0, options = {}) {
      if (!native?.capture || !has("capture")) return Promise.resolve(null);
      const src = typeof source === "number" ? `screen:${source}` : typeof source === "string" ? source : `window:${source.id}`;
      return new Promise((resolve) => {
        native.capture!(src, Math.max(16, Math.round(options.maxSize ?? 2048)), (id, w, h) => resolve(id ? bitmap(id, w, h) : null));
      });
    },
    thumbnail(path, options = {}) {
      return new Promise<OSImage>((resolve, reject) => {
        if (!native?.thumbnail || !has("thumbnail")) { reject(unavailable("thumbnail", info.platform)); return; }
        native.thumbnail(path, Math.max(16, Math.round(options.size ?? 256)), (id, w, h) => {
          if (id) resolve(bitmap(id, w, h));
          else reject(new Error(`ThreeRT.os.thumbnail: no preview of ${path}`));
        });
      });
    },

    emoji(text, options = {}) {
      const size = Math.max(8, Math.min(1024, Math.round(options.size ?? 128)));
      const OC = (globalThis as any).OffscreenCanvas;
      if (typeof OC !== "function") return Promise.reject(unavailable("emoji", info.platform));
      const c = new OC(size, size);
      const g = c.getContext("2d");
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = `${Math.round(size * 0.82)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
      g.fillText(text, size / 2, size * 0.54);
      return (globalThis as any).createImageBitmap(c);
    },

    watch(read, fn, intervalMs = 2000) {
      let last = JSON.stringify(read());
      const timers = globalThis as unknown as { setInterval(f: () => void, ms: number): number; clearInterval(id: number): void };
      const t = timers.setInterval(() => {
        const v = read();
        const s = JSON.stringify(v);
        if (s !== last) { last = s; fn(v); }
      }, Math.max(250, intervalMs));
      return () => timers.clearInterval(t);
    },
  };
  return os;
}

/** Mount `ThreeRT.os` (idempotent). Safe without `__native.os`: the page then sees no providers. */
export function installOS(): OSAssets {
  const g = globalThis as any;
  const rt = g.ThreeRT ?? (g.ThreeRT = {});
  if (!rt.os) Object.defineProperty(rt, "os", { value: createOS(g.__native?.os), enumerable: true, configurable: true });
  return rt.os as OSAssets;
}
