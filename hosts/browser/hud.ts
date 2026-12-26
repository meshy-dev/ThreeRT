// A HUD of components in a page (docs/HUD.md): PocketJS draws it into a canvas over everything else, and the fingers
// are divided. **What the HUD painted takes a finger, for as long as it is down; the page gets all the others** as the
// pointer events it would have without a HUD.
import { createWasmUi } from "pocketjs-web/wasm-ops.js";
import { createUiLayer } from "pocketjs-web/ui-layer.js";
import { Fingers } from "./fingers.ts";
import { hudZoom } from "./zoom.ts";

const HZ = 60;

/** `hud`: its script. `from`: the folder with its hud.pak and with pocketjs.wasm. */
export async function showHud(hud: () => void, from: URL): Promise<void> {
  const get = async (name: string) => {
    const r = await fetch(new URL(name, from));
    if (!r.ok) throw new Error(`${name}: ${r.status}`);
    return r.arrayBuffer();
  };
  const [wasm, pak] = await Promise.all([get("pocketjs.wasm"), get("hud.pak")]);

  const canvas = document.createElement("canvas");
  Object.assign(canvas.style, { position: "fixed", left: "0", top: "0", zIndex: "2147483000", pointerEvents: "none" });
  let zoom = 1, size: [number, number] = [0, 0];
  const measure = () => {
    const ratio = devicePixelRatio;
    zoom = hudZoom(innerWidth, innerHeight, ratio);
    size = [Math.max(1, Math.round(innerWidth * ratio / zoom)), Math.max(1, Math.round(innerHeight * ratio / zoom))];
    canvas.style.width = `${size[0] * zoom / ratio}px`;
    canvas.style.height = `${size[1] * zoom / ratio}px`;
  };
  measure();
  const ui = await createWasmUi(wasm, { width: size[0], height: size[1], rasterDensity: 2, host: "threert-browser" });
  ui.boot("hud.js", { host: "threert-browser", tickHz: HZ, pak, evaluate: hud });
  document.body.append(canvas);
  addEventListener("resize", () => { measure(); ui.resizeViewport(...size); });
  const layer = createUiLayer(canvas, { get viewport() { return size; }, drawHash: () => ui.drawHash(), renderPremultiplied: (n: number) => ui.renderPremultiplied(n) }), fingers = new Fingers();

  const place = (x: number, y: number) => ({ x: x * devicePixelRatio / zoom, y: y * devicePixelRatio / zoom });
  const mine = (e: { clientX: number; clientY: number }) => { const { x, y } = place(e.clientX, e.clientY); return ui.ops.hitTest(x, y) !== 0; };
  // The HUD's pointers, and the ones whose click is still to come.
  const held = new Set<number>(), clicks = new Set<number>();
  const pointer = (e: PointerEvent) => {
    const { type, pointerId } = e;
    if (type === "pointerdown") {
      clicks.delete(pointerId);
      if (e.button !== 0 || !mine(e)) return;
      held.add(pointerId);
      // It stays the HUD's outside the window, and the page does not get it once more as a mouse.
      canvas.setPointerCapture(pointerId);
      e.preventDefault();
    } else if (!held.has(pointerId)) return;
    e.stopImmediatePropagation();
    if (type === "pointerup" || type === "pointercancel") { held.delete(pointerId); clicks.add(pointerId); }
    fingers.add({ type, pointerId, ...place(e.clientX, e.clientY) });
  };
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"] as const) addEventListener(type, pointer, { capture: true });
  addEventListener("click", e => { if (clicks.delete((e as PointerEvent).pointerId)) { e.stopImmediatePropagation(); e.preventDefault(); } }, { capture: true });
  addEventListener("blur", () => { held.clear(); fingers.cancel(); });
  // A page that goes by touch events: one is about several fingers, so it is kept from the page if all are the HUD's.
  const touches = new Set<number>();
  const touch = (e: TouchEvent) => {
    const changed = [...e.changedTouches];
    if (e.type === "touchstart") for (const t of changed) if (mine(t)) touches.add(t.identifier);
    if (changed.every(t => touches.has(t.identifier))) { e.stopImmediatePropagation(); if (e.cancelable) e.preventDefault(); }
    if (e.type === "touchend" || e.type === "touchcancel") for (const t of changed) touches.delete(t.identifier);
  };
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) addEventListener(type, touch, { capture: true, passive: false });

  let last = performance.now(), owed = 0;
  requestAnimationFrame(function frame(now) {
    requestAnimationFrame(frame);
    // A frame of a 60 Hz screen is one turn, however unevenly the browser calls.
    const turns = Math.max(0, now - last) * HZ / 1000;
    owed = Math.min(4, owed + (Math.abs(turns - 1) < 0.2 ? 1 : turns));
    last = now;
    const due = Math.floor(owed);
    if (!due) return;
    owed -= due;
    ui.advance({ buttons: 0, contacts: fingers.take() }, due);
    layer.present(Math.min(4, zoom));
  });
}
