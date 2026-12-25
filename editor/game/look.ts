// The player's hands on the paused game's camera: a drag goes around what is under the pointer, the wheel comes closer
// to it, the right button or Shift moves to the side, and keys fly. A press that does not move is a click.
import * as THREE from "three/webgpu";
import { realNow } from "./clock.ts";
import type { FreeCamera } from "./free.ts";
import { isWindow } from "./input.ts";
import type { Under } from "./pick.ts";
import type { Stage, View } from "./stage.ts";

export interface LookHost {
  under(x: number, y: number): Under | undefined;
  /** `began`: when the button went down. */
  click(x: number, y: number, began: number): void;
  /** A drag has begun. */
  begun(): void;
  /** The camera stands somewhere else now. */
  moved(): void;
}

/** So many pixels a hand moves in a click. */
const STILL = 4;
/** Without anything to go by, this far away. */
const REACH = 8;
const FLY: Record<string, [right: number, up: number, ahead: number]> = { KeyW: [0, 0, 1], KeyS: [0, 0, -1], KeyD: [1, 0, 0], KeyA: [-1, 0, 0], KeyE: [0, 1, 0], KeyQ: [0, -1, 0] };

export class Look {
  private readonly stage: Stage;
  private readonly host: LookHost;
  private drag?: { x: number; y: number; from: { x: number; y: number }; side: boolean; button: number; began: number; going?: { camera: FreeCamera; around?: THREE.Vector3 } };
  private readonly keys = new Set<string>();
  private fast = false;
  private flown = 0;
  /** How far away the things are that the player looks at. */
  private reach?: number;

  constructor(stage: Stage, host: LookHost) { this.stage = stage; this.host = host; }

  moved() { this.host.moved(); }

  /** The game goes on. */
  end() { this.drag = undefined; this.keys.clear(); this.reach = undefined; }

  /** The player types now. */
  still() { this.keys.clear(); }

  /** An event of the paused game that is not for the panel, unless a drag has come over it. */
  handle(e: Event, onPanel: boolean) {
    const p = e as PointerEvent, { type } = e;
    if (type === "pointermove" && this.drag) this.pull(p);
    else if (type === "pointerup" && this.drag?.button === p.button || type === "pointercancel") {
      const { drag } = this;
      this.drag = undefined;
      if (type === "pointerup" && drag && !drag.going && drag.button === 0 && !drag.side) this.host.click(drag.from.x, drag.from.y, drag.began);
    // A key can be let go of there too.
    } else if (onPanel && type !== "keyup") return;
    else if (type === "pointerdown" && !this.drag) this.drag = { x: p.clientX, y: p.clientY, from: { x: p.clientX, y: p.clientY }, side: p.button !== 0 || p.shiftKey, button: p.button, began: realNow() };
    else if (type === "wheel") this.wheel(e as WheelEvent);
    else if (type === "keydown" || type === "keyup") this.key(e as KeyboardEvent);
    else if (type === "blur" && isWindow(e.target)) this.keys.clear();
    // The page must not scroll, open its menu, select text or take the focus from a note that has been begun.
    if (type === "wheel" || type === "contextmenu" || type === "mousedown" || type === "touchmove") e.preventDefault();
  }

  private pull(p: PointerEvent) {
    const d = this.drag!, { clientX: x, clientY: y } = p;
    // Let go of outside of the window.
    if (!p.buttons) { this.drag = undefined; return; }
    if (!d.going) {
      if (Math.hypot(x - d.from.x, y - d.from.y) <= STILL) return;
      const under = this.host.under(d.from.x, d.from.y), camera = this.camera(under?.view);
      if (!camera) { this.drag = undefined; return; }
      if (under && !under.sky) this.reach = this.depth(under.point);
      this.host.begun();
      d.going = { camera, around: under && !under.sky ? under.point : undefined };
    }
    const { camera, around } = d.going, dx = x - d.x, dy = y - d.y, { height, pixel } = this.lens(around && this.depth(around));
    d.x = x; d.y = y;
    if (d.side) camera.move(-dx * pixel, dy * pixel);
    else if (around) camera.turn(around, 2 * Math.PI * dx / height, 2 * Math.PI * dy / height);
    // The sky is taken by the hand and turned.
    else camera.turn(camera.at.clone(), -dx * this.lens(1).pixel, -dy * this.lens(1).pixel);
    this.host.moved();
  }

  private wheel(e: WheelEvent) {
    const under = this.host.under(e.clientX, e.clientY), camera = this.camera(under?.view), lines = e.deltaMode ? 16 : 1, by = Math.exp(Math.min(120, Math.max(-120, e.deltaY * lines)) * 0.002);
    if (!camera) return;
    if (under && !under.sky) { camera.near(under.point, by); this.reach = this.depth(under.point); } else camera.move(0, 0, (1 - by) * this.far());
    this.host.moved();
  }

  private key(e: KeyboardEvent) {
    this.fast = e.shiftKey;
    // One that repeats was down before the pause.
    if (e.type === "keyup") this.keys.delete(e.code);
    else if (!e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && FLY[e.code] && this.camera()) { if (!this.keys.size) this.flown = realNow(); this.keys.add(e.code); }
  }

  /** Runs on every paused frame. */
  frame() {
    const camera = this.keys.size ? this.camera() : undefined, now = realNow(), step = Math.min(0.1, (now - this.flown) / 1000) * this.far() * (this.fast ? 3 : 1);
    this.flown = now;
    if (!camera) return;
    for (const k of this.keys) camera.move(...FLY[k].map(v => v * step) as [number, number, number]);
    this.host.moved();
  }

  /** The free camera. It starts from the view that is meant, or from the one that shows the world. */
  private camera(view?: View): FreeCamera | undefined {
    const main = this.stage.view, flat = (v?: View) => !!(v?.camera as THREE.OrthographicCamera | undefined)?.isOrthographicCamera;
    // A display on top is no place to look around from.
    return this.stage.look((view?.area && !(flat(view) && !flat(main)) ? view : main)?.own);
  }

  private depth(point: THREE.Vector3): number {
    const { free } = this.stage;
    return free ? Math.max(0.01, point.clone().sub(free.at).dot(new THREE.Vector3(0, 0, -1).applyQuaternion(free.turned))) : REACH;
  }

  private far(): number {
    if (this.reach === undefined) {
      const { innerWidth: w, innerHeight: h } = window, under = this.host.under(w / 2, h / 2);
      this.reach = under && !under.sky ? this.depth(under.point) : REACH;
    }
    return this.reach;
  }

  /** The height of the picture on the window, and how large one of its pixels is in the world, so far away. */
  private lens(depth = this.far()): { height: number; pixel: number } {
    const { free } = this.stage, view = this.stage.views().find(v => v.own && free?.is(v.own)), camera = view?.camera, box = view?.renderer.domElement.getBoundingClientRect();
    const height = (box?.height || innerHeight) * (view?.area?.w ?? 1), tall = 2 / Math.abs(camera?.projectionMatrix.elements[5] || 1);
    return { height, pixel: tall * ((camera as THREE.OrthographicCamera | undefined)?.isOrthographicCamera ? 1 : depth) / height };
  }
}
