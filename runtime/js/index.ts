// ThreeRT native runtime (web-platform globals for JavaScriptCore guests):
// events, timers, console, web utilities, window surface, Canvas 2D, and networking.
//
// Dependencies point one way: runtime/js never imports webgpu/js or renderer/.
// WebGPU builds boot through webgpu/js/index.ts, which calls installRuntime() then installWebGPU().
import * as events from "./core/events.ts";
import * as timers from "./core/timers.ts";
import { console } from "./core/console.ts";
import * as web from "./core/web.ts";
import * as win from "./core/window.ts";
import * as dom from "./core/dom.ts";
import * as input from "./core/input.ts";
import { createDevice } from "./core/device.ts";
import { installCanvas2D } from "./canvas2d.ts";
import { installNet } from "./net.ts";
import { installThreeRTCapabilities } from "./core/capabilities.ts";
import { installOS } from "./os.ts";
import { installWasm } from "./core/wasm.ts";

export * from "./core/capabilities.ts";
export type * from "./os.ts";

let installed = false;

export function installRuntime() {
  if (installed) return;
  installed = true;

  const g = globalThis as any;
  g.window = g; g.self = g; g.top = g; g.parent = g; g.frames = g;
  g.console = console;

  // events
  for (const k of ["Event", "CustomEvent", "UIEvent", "FocusEvent", "MouseEvent", "PointerEvent", "WheelEvent", "KeyboardEvent",
    "InputEvent", "CompositionEvent", "SubmitEvent", "ErrorEvent", "MessageEvent", "CloseEvent", "ProgressEvent", "EventTarget"] as const) {
    g[k] = (events as any)[k];
  }
  g.DOMException = events.DOMExceptionImpl;

  // window is an EventTarget whose methods live on the global object
  const windowTarget = new events.EventTarget();
  g.addEventListener = windowTarget.addEventListener.bind(windowTarget);
  g.removeEventListener = windowTarget.removeEventListener.bind(windowTarget);
  g.dispatchEvent = (e: events.Event) => windowTarget.dispatchEvent(e);
  events.defineHandlers(g, [...events.HANDLER_TYPES, "beforeunload", "unload", "pagehide", "pageshow", "message", "online", "offline", "popstate", "hashchange", "storage", "unhandledrejection"]);
  for (const type of [...events.HANDLER_TYPES, "beforeunload", "unload", "pagehide", "message"]) {
    const desc = Object.getOwnPropertyDescriptor(g, "on" + type)!;
    Object.defineProperty(g, "on" + type, {
      configurable: true, enumerable: true,
      get: () => desc.get!.call(windowTarget),
      set: (v) => desc.set!.call(windowTarget, v),
    });
  }
  events.defineHandlers(events.EventTarget.prototype, []);

  // timers
  Object.assign(g, {
    setTimeout: timers.setTimeout, setInterval: timers.setInterval, clearTimeout: timers.clearTimeout, clearInterval: timers.clearInterval,
    requestAnimationFrame: timers.requestAnimationFrame, cancelAnimationFrame: timers.cancelAnimationFrame,
    queueMicrotask: timers.queueMicrotask,
    requestIdleCallback: (cb: any) => timers.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 1),
    cancelIdleCallback: timers.clearTimeout,
  });

  // performance
  const marks = new Map<string, number>();
  g.performance = {
    now: () => __native.sys.now(),
    timeOrigin: Date.now() - __native.sys.now(),
    mark: (n: string) => { marks.set(n, __native.sys.now()); },
    measure: () => {},
    getEntriesByName: () => [], getEntriesByType: () => [], clearMarks: () => marks.clear(), clearMeasures: () => {},
    memory: undefined,
    toJSON() { return {}; },
  };

  // web utilities
  Object.assign(g, {
    URL: web.URL, URLSearchParams: web.URLSearchParams, TextEncoder: web.TextEncoder, TextDecoder: web.TextDecoder,
    atob: web.atob, btoa: web.btoa, crypto: web.crypto, AbortController: web.AbortController, AbortSignal: web.AbortSignal,
    structuredClone: web.structuredClone,
  });

  // window surface
  Object.defineProperties(g, {
    innerWidth: { get: () => win.viewport.width, configurable: true },
    innerHeight: { get: () => win.viewport.height, configurable: true },
    outerWidth: { get: () => win.viewport.width, configurable: true },
    outerHeight: { get: () => win.viewport.height, configurable: true },
    devicePixelRatio: { get: () => win.viewport.dpr, configurable: true },
    scrollX: { value: 0, configurable: true }, scrollY: { value: 0, configurable: true },
    pageXOffset: { value: 0, configurable: true }, pageYOffset: { value: 0, configurable: true },
    screenX: { value: 0, configurable: true }, screenY: { value: 0, configurable: true },
    isSecureContext: { value: true, configurable: true },
    origin: { get: () => win.location.origin, configurable: true },
    closed: { value: false, configurable: true },
    name: { value: "", writable: true, configurable: true },
  });
  Object.assign(g, {
    location: win.location, history: win.history, navigator: win.navigator, screen: win.screen,
    localStorage: win.localStorage, sessionStorage: win.sessionStorage, Storage: win.Storage,
    matchMedia: win.matchMedia, alert: win.alert, confirm: win.confirm, prompt: win.prompt, open: win.open,
    close: () => __native.sys.closeWindow(), focus: () => {}, blur: () => {}, scrollTo: () => {}, scroll: () => {}, scrollBy: () => {},
    print: () => {}, stop: () => {}, postMessage: () => {},
  });

  // WebAssembly's promise APIs settle without the platform run loop (see core/wasm.ts)
  installWasm();

  // optional native subsystems (only mounted when the host installs them on __native)
  if (__native.c2d) installCanvas2D();
  if (__native.net) installNet();
  const threert = installThreeRTCapabilities() as any;
  Object.assign(threert, createDevice());
  // the benchmark's marks (mobile/bench): `[bench] <name> <ms since process start> <json>` in the host's log
  const mark = (__native.sys as any).mark;
  if (typeof mark === "function") g.__bench = { mark: (name: string, extra?: object) => mark(String(name), extra ?? {}) };
  installOS(); // ThreeRT.os: app icons, wallpaper, appearance... (empty without __native.os)

  // The document: elements keep their tree, <canvas> is a surface, the first WebGPU canvas is the screen
  Object.assign(g, dom.globals, input.globals);
  const document = dom.doc;
  g.document = document;
  windowTarget.addEventListener("focus", () => { document._focused = true; });
  windowTarget.addEventListener("blur", () => { document._focused = false; });
  // the document's events reach the window (window is not a Node here)
  document._eventParent = () => windowTarget;
  const TOUCH = ["touchstart", "touchmove", "touchend", "touchcancel"];
  if (__boot.touch) events.defineHandlers(g, TOUCH);
  events.defineHandlers(dom.Node.prototype, [...events.HANDLER_TYPES, ...TOUCH]);
  g.visualViewport = Object.assign(new events.EventTarget(), {
    get width() { return win.viewport.width; }, get height() { return win.viewport.height; },
    offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1,
  });

  g.__rt = {
    boot() {},
    timers(now: number) { timers.runTimers(now); },
    frame(now: number) { timers.runFrame(now); },
    pendingFrames() { return timers.pendingFrames(); },
    windowEvent(name: string, ...data: number[]) {
      win.windowEvent(windowTarget, document, name, data);
      if (name === "resize") g.visualViewport.dispatchEvent(new events.Event("resize"));
    },
    // input (core/input.ts): CSS px, the host's pointer ids
    pointer: input.pointer,
    wheel: input.wheel,
    key: input.key,
    text: input.text,
    modifiers: input.modifiers,
    unload() {
      try { windowTarget.dispatchEvent(new events.Event("pagehide")); windowTarget.dispatchEvent(new events.Event("unload")); } catch { /* */ }
    },
  };
}
