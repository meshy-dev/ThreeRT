// Android supplies normalized inputs. Synthesize the same DOM events for both hosts so each
// title keeps its own steering, timing, gestures, and buttons. No per-frame work when idle.
import type { Button, Profile } from "./profiles.ts";

export type PadEvent =
  | { type: "button"; code: Button; down: boolean }
  | { type: "axis"; lx: number; ly: number; rx: number; ry: number }
  | { type: "cancel" };

export type Game = Pick<Profile, "trial" | "controls"> & { roomRequired?: boolean };

export function visible(selector: string): HTMLElement | undefined {
  const e = document.querySelector<HTMLElement>(selector);
  if (!e || e.hidden || e.matches(":disabled") || e.closest("[hidden], .hidden")) return;
  if (e.offsetWidth === 0 && e.offsetHeight === 0) return;
  for (let p: HTMLElement | null = e; p; p = p.parentElement) {
    if (p.style?.display === "none" || p.style?.visibility === "hidden") return;
  }
  return e;
}

export function click(selector: string) {
  const e = visible(selector);
  if (e) e.click();
  return !!e;
}

function key(code: string, down: boolean) {
  const key = code === "Space" ? " " : code.startsWith("Key") ? code.slice(3).toLowerCase() : code;
  document.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", {
    bubbles: true, cancelable: true, key, code,
  }));
}

const normalized = (v: number) => Number.isFinite(v) ? Math.max(-1, Math.min(v, 1)) : 0;
const curve = (v: number) => Math.sign(v) * (Math.max(Math.abs(normalized(v)) - .17, 0) / .83) ** 1.6;

type Contact = { target: HTMLElement; id: number; x: number; y: number };

// Synthetic PointerEvents do not establish browser capture. Track each
// contact separately so an aim drag can continue while a throw is held.
function touch(point: Contact, phase: "down" | "move" | "up" | "cancel", dx = 0, dy = 0) {
  const end = phase === "up" || phase === "cancel";
  point.x += dx;
  point.y += dy;
  point.target.dispatchEvent(new PointerEvent("pointer" + phase, {
    pointerId: point.id, pointerType: "touch", isPrimary: point.id === 0x7401,
    clientX: point.x, clientY: point.y, screenX: point.x, screenY: point.y,
    movementX: dx, movementY: dy, button: phase === "move" ? -1 : 0,
    buttons: end ? 0 : 1, pressure: end ? 0 : .5, bubbles: true, cancelable: true, view: window,
  }));
  if (end && point.target.hasPointerCapture?.(point.id)) point.target.releasePointerCapture(point.id);
}

export class Controller {
  readonly game: Game;
  private held = new Map<string, string>();
  private x = .5;
  private y = .4;
  private vx = 0;
  private vy = 0;
  private buttons = 0;
  private capture?: Element;
  private cursor?: HTMLElement;
  private raf = 0;
  private t = 0;
  private aim?: Contact;
  private pack?: Contact;

  constructor(game: Game) { this.game = game; }

  // One physical button, stick direction or trigger per source. Releasing the stick cannot
  // release a key still held via the D-pad or a trigger. Suppress Android auto-repeat too.
  hold(source: string, action: string | undefined, down: boolean) {
    const previous = this.held.get(source);
    if (previous !== undefined) {
      if (down) return;
      this.held.delete(source);
      if (previous && !this.has(previous)) this.send(previous, false);
    } else if (down && action) {
      const duplicate = this.has(action);
      this.held.set(source, action);
      if (!duplicate) this.send(action, true);
    }
  }

  private has(action: string) {
    for (const v of this.held.values()) if (v === action) return true;
    return false;
  }

  private send(action: string, down: boolean) {
    if (action === "KeyJ" && this.game.trial === "snowball") {
      if (down) {
        const target = document.querySelector<HTMLElement>("#sb-touch.on:not(.idle) .throw");
        if (!target) return;
        const b = target.getBoundingClientRect?.();
        this.pack = { target, id: 0x7402, x: b?.width ? b.left + b.width/2 : innerWidth * .89,
          y: b?.height ? b.top + b.height/2 : innerHeight * .89 };
        touch(this.pack, "down");
      } else if (this.pack) {
        touch(this.pack, "up");
        this.pack = undefined;
      }
      return;
    }
    switch (action) {
      case "NextCar": if (down) click("#car-next"); return;
      case "PrevCar": if (down) click("#car-prev"); return;
      case "Mouse0": case "Mouse2": this.pointer(down ? "down" : "up", action === "Mouse0" ? 0 : 2); return;
      case "WheelUp": case "WheelDown":
        if (down) document.querySelector("canvas")?.dispatchEvent(new WheelEvent("wheel", {
          deltaY: action === "WheelUp" ? -100 : 100, bubbles: true, cancelable: true,
          clientX: innerWidth * this.x, clientY: innerHeight * this.y,
        }));
        return;
      default: key(action, down);
    }
  }

  private menu() {
    switch (this.game.trial) {
      case "derby": return click("#resume") || click("#retry") || click("#start") || click("#play");
      case "snowball": return click("#sb-resume") || click("#sb-again") || click("#sb-go");
      case "drift": return click("#nd-hud .nd-overlay button.hit");
      default: return false;
    }
  }

  input(e: PadEvent) {
    if (e.type === "cancel") { this.reset(); return; }
    const controls = this.game.controls;
    if (e.type === "button") {
      const button = e.code;
      if (!Object.hasOwn(controls, button)) return;
      if (e.down && (button === "a" || button === "start") && !this.held.has(button) && this.menu()) {
        this.held.set(button, "");
        return;
      }
      const action = controls[button];
      this.hold(button, this.game.trial === "snowball" && action === "Mouse0" ? "KeyJ" : action, e.down);
      return;
    }

    if (controls.stick !== "pointer") {
      const arrow = controls.stick === "arrows";
      this.direction("ls-up", arrow ? "ArrowUp" : "KeyW", -e.ly);
      this.direction("ls-down", arrow ? "ArrowDown" : "KeyS", e.ly);
      this.direction("ls-left", arrow ? "ArrowLeft" : "KeyA", -e.lx);
      this.direction("ls-right", arrow ? "ArrowRight" : "KeyD", e.lx);
    }
    if (controls.aim === "arrows") {
      this.direction("rs-up", "ArrowUp", -e.ry);
      this.direction("rs-down", "ArrowDown", e.ry);
      this.direction("rs-left", "ArrowLeft", -e.rx);
      this.direction("rs-right", "ArrowRight", e.rx);
      return;
    }
    this.vx = curve(e.rx) || (controls.stick === "pointer" ? curve(e.lx) : 0);
    this.vy = curve(e.ry) || (controls.stick === "pointer" ? curve(e.ly) : 0);
    if (!this.vx && !this.vy && this.aim) this.stopAim();
    if ((this.vx || this.vy) && !this.raf) {
      this.t = performance.now();
      this.raf = requestAnimationFrame(this.advance);
    }
  }

  private direction(source: string, key: string, value: number) {
    this.hold(source, key, normalized(value) > (this.held.has(source) ? .26 : .46));
  }

  private advance = () => {
    this.raf = 0;
    if (!this.vx && !this.vy) return;
    const t = performance.now();
    const dt = Math.max(0, Math.min(50, t - this.t)) * .001;
    this.t = t;
    if (this.game.controls.aim === "relative") {
      this.look(this.vx * dt * 540, this.vy * dt * 420);
    } else {
      this.move(this.x + this.vx * dt * .75, this.y + this.vy * dt * .75 * innerWidth / innerHeight);
      this.showCursor();
    }
    this.raf = requestAnimationFrame(this.advance);
  };

  private showCursor() {
    if (!document.body) return;
    if (!this.cursor) {
      const e = document.createElement("div");
      e.setAttribute("aria-hidden", "true");
      e.style.cssText = "position:fixed;pointer-events:none;z-index:2147483646;width:12px;height:12px;" +
        "border:2px solid #fff;border-radius:50%;background:#0c1729aa;box-shadow:0 0 0 2px #13213799";
      document.body.appendChild(e);
      this.cursor = e;
    }
    this.cursor.style.left = (innerWidth * this.x - 8) + "px";
    this.cursor.style.top = (innerHeight * this.y - 8) + "px";
  }

  move(x: number, y: number) {
    const oldX = this.x, oldY = this.y;
    this.x = Math.max(0, Math.min(1 - 1 / innerWidth, x));
    this.y = Math.max(0, Math.min(1 - 1 / innerHeight, y));
    this.look((this.x - oldX) * innerWidth, (this.y - oldY) * innerHeight);
  }

  private stopAim(cancel = false) {
    if (this.aim) touch(this.aim, cancel ? "cancel" : "up");
    this.aim = undefined;
  }

  private look(dx: number, dy: number) {
    if (this.game.trial !== "snowball") return this.pointer("move", -1, dx, dy);
    // Keep the virtual finger inside the right control zone. Lift and
    // re-center for a continuous turn without a jump or pointer lock.
    if (this.aim && (!this.aim.target.isConnected || this.aim.x + dx < innerWidth * .46 ||
        this.aim.x + dx > innerWidth * .98 || this.aim.y + dy < 5 || this.aim.y + dy > innerHeight - 5)) this.stopAim();
    if (!this.aim) {
      const target = document.querySelector<HTMLElement>("#sb-touch.on:not(.idle) .zone.r");
      if (!target) return;
      this.aim = { target, id: 0x7401, x: innerWidth * .72, y: innerHeight * .5 };
      touch(this.aim, "down");
    }
    touch(this.aim, "move", dx, dy);
  }

  private pointer(kind: "down" | "move" | "up" | "cancel", button: number, dx = 0, dy = 0) {
    const clientX = this.x * innerWidth, clientY = this.y * innerHeight;
    const target = this.capture ?? document.elementFromPoint?.(clientX, clientY) ?? document.querySelector("canvas");
    if (!target) return;
    const bit = button === 0 ? 1 : 2;
    if (kind === "down") {
      this.capture = target;
      this.buttons |= bit;
    } else if (kind === "up") this.buttons &= ~bit;
    else if (kind === "cancel") this.buttons = 0;
    const init = {
      view: window, clientX, clientY, movementX: dx, movementY: dy,
      button, buttons: this.buttons, bubbles: true, cancelable: true,
      pointerType: "mouse", isPrimary: true, pointerId: 1,
    };
    const allow = target.dispatchEvent(new PointerEvent("pointer" + kind, init));
    if (kind !== "cancel" && allow) {
      target.dispatchEvent(new MouseEvent("mouse" + kind, { ...init, button: Math.max(button, 0) }));
      if (kind === "up" && button === 0 && target === this.capture && target.localName !== "canvas") {
        target.dispatchEvent(new MouseEvent("click", init));
      }
    }
    if (!this.buttons) this.capture = undefined;
  }

  reset() {
    cancelAnimationFrame(this.raf);
    this.raf = this.vx = this.vy = 0;
    this.cursor?.remove();
    this.cursor = undefined;
    if (this.capture) this.pointer("cancel", -1);
    this.stopAim(true);
    if (this.pack) {
      touch(this.pack, "cancel");
      this.pack = undefined;
    }
    for (const action of new Set(this.held.values())) {
      if (action && !action.startsWith("Mouse")) this.send(action, false);
    }
    this.held.clear();
  }
}
