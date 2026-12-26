// Keeps the player's hands off the game while it is paused, and gives everything back on resume.
//
// The listeners below are the first on the window, in the capture phase, so they see every event before the game
// does and can keep it from the game. Events that belong to the tool's own panel never reach the game at all.
import { realNow } from "./clock.ts";

const TYPES = ["keydown", "keyup", "keypress", "pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture", "gotpointercapture",
  "pointerover", "pointerout", "pointerenter", "pointerleave", "mousedown", "mousemove", "mouseup", "mouseover", "mouseout", "mouseenter", "mouseleave", "click", "dblclick", "auxclick", "contextmenu", "wheel",
  "touchstart", "touchmove", "touchend", "touchcancel", "input", "change", "focus", "blur", "focusin", "focusout",
  "compositionstart", "compositionupdate", "compositionend", "pointerlockchange", "pointerlockerror", "resize", "visibilitychange"];

/** Whether an event is the window's own. On the desktop host its target is another object than `window`. */
export const isWindow = (target: EventTarget | null) => !!target && !(target as Partial<Node>).nodeType;

export interface InputHost {
  /** The pause key was pressed. */
  toggle(): void;
  /** The game's time, for the events it gets. */
  now(): number;
  /** The mouse was moved while the game runs, and the game has not caught it. */
  moved(): void;
  /** An event for the tool: any on its panel, and all of them while paused. */
  handle(e: Event, onPanel: boolean): void;
}

/** A press that the game has heard of, and where the pointer was when it last heard of that. */
interface Press { target: EventTarget; init: PointerEventInit }
/** The bit of each button in `buttons`. */
const BITS = [1, 4, 2, 8, 16];
/** So long after a wheel event, in milliseconds, another one belongs to the same swipe: it rolls on when the fingers have gone. */
const ROLLS = 100;

export class InputGate {
  paused = false;
  private readonly panel: () => Element | undefined;
  private readonly host: InputHost;
  private readonly hotkey: string;
  /** Keys the game believes are down, and those that really are. */
  private readonly told = new Map<string, KeyboardEventInit>();
  private readonly down = new Set<string>();
  /** The same for each pointer's buttons, and for the mouse's in its own events: browsers send a pointerdown for the first
   *  one only, and a mousedown for each. */
  private readonly presses = new Map<string, Press>();
  private readonly held = new Map<number, number>();
  private readonly clicks = new Map<number, Press>();
  private buttons = 0;
  /** The same for fingers on a screen. */
  private readonly touchesTold = new Map<number, Touch>();
  private touches = new Set<number>();
  /** What the game believes the mouse is over, and what that is. */
  private overTold: Element | null = null;
  private over: Element | null = null;
  /** A press that began in the pause and is not over yet. */
  private rest = false;
  /** When the wheel last turned, and whether it began to in the pause. */
  private rolled = -Infinity;
  private rolling = false;
  private readonly captured = new Set<{ el: Element; id: number }>();
  private locked: Element | null = null;
  private focused: HTMLElement | null = null;
  private before: HTMLElement | null = null;
  private replaying = false;
  private view = "";
  /** The window has another size since the pause began. */
  private resized = false;
  /** The page is about to go: a game saves its progress then. */
  private leaving = false;

  constructor(panel: () => Element | undefined, host: InputHost, hotkey = "Backquote") {
    this.panel = panel; this.host = host; this.hotkey = hotkey;
    this.view = this.viewport();
    for (const type of TYPES) window.addEventListener(type, e => this.see(e), { capture: true, passive: false });
    for (const type of ["pagehide", "pageshow"]) window.addEventListener(type, () => { this.leaving = type === "pagehide"; }, true);
    const gate = this, { captured } = this, { setPointerCapture: capture, releasePointerCapture: release } = Element.prototype;
    Element.prototype.setPointerCapture = function (id) { captured.add({ el: this, id }); capture.call(this, id); };
    // To the browser, a finger that was lifted in the pause is gone, and letting go of it an error.
    Element.prototype.releasePointerCapture = function (id) { if (!gate.replaying || this.hasPointerCapture(id)) release.call(this, id); };
  }

  private viewport() { return `${innerWidth} ${innerHeight} ${devicePixelRatio}`; }

  private see(e: Event) {
    if (this.replaying) return;
    const { type } = e, key = e as KeyboardEvent, pointer = e as PointerEvent;
    // The panel's layout can look like a window change. A paused game gets only real ones, and what comes after them: the
    // desktop host says so again when the page's boxes have their new sizes.
    if (type === "resize") {
      const now = this.viewport();
      if (now !== this.view) this.resized = true;
      if (this.paused && !this.resized) e.stopImmediatePropagation();
      this.view = now;
      return;
    }
    if (type === "visibilitychange" && this.leaving) return;
    const again = type === "keydown" && this.down.has(key.code) && !key.repeat;
    // A free-camera key can still be down when play goes on. What is left of that press is not for the game either.
    const ours = !again && this.down.has(key.code) && !this.told.has(key.code);
    if (type === "keydown") this.down.add(key.code);
    if (type === "keyup") this.down.delete(key.code);
    const press = /^pointer(down|move|up|cancel)$/.test(type), mouse = /^mouse(down|move|up)$/.test(type), { pointerId: id, button, buttons } = pointer;
    if (press) if (buttons && type !== "pointercancel") this.held.set(id, buttons); else this.held.delete(id);
    if (mouse) this.buttons = buttons;
    if (type.startsWith("touch")) this.touches = new Set(Array.from((e as TouchEvent).touches, t => t.identifier));
    const target = e.target as Node | null, onWindow = isWindow(target), onPanel = !!target && !onWindow && !!this.panel()?.contains?.(target);
    if (type === "blur" && onWindow) { this.down.clear(); this.held.clear(); this.buttons = 0; }
    if (/^pointer(over|out)$/.test(type) && pointer.pointerType === "mouse") this.over = type === "pointerover" && !onPanel ? target as Element : null;
    const typing = onPanel && (target as Element).getAttribute("data-act") === "note" && !!(target as HTMLInputElement).value;
    // Pressing the pause button would take the focus from the game before the click arrives.
    if (type === "pointerdown" && onPanel && !this.paused) this.before = document.activeElement as HTMLElement | null;
    if (type === "mousedown" && onPanel && !this.paused) e.preventDefault();
    if ((type === "keydown" || type === "keyup") && key.code === this.hotkey && !typing) {
      e.stopImmediatePropagation();
      if (type === "keydown" && !key.repeat && !again) this.host.toggle();
      return;
    }
    if (type === "pointermove" && !this.paused && !document.pointerLockElement) this.host.moved();
    if (type === "wheel") {
      this.rolling = this.paused || this.rolling && realNow() - this.rolled < ROLLS;
      this.rolled = realNow();
    }
    // The end of a press that the game knows of is the game's, also over the panel. One that began in the pause is not.
    const known = !this.paused && (press ? this.pressed(id).length > 0 : type === "mouseup" ? this.clicks.has(button) : type === "mousemove" && this.clicks.size > 0);
    if (!this.paused && !onPanel && (ours || this.strange(e, known))) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (this.paused || onPanel && !known) {
      e.stopImmediatePropagation();
      // A link or a form of the paused game would load another page.
      if (!onPanel && (type === "click" || type === "auxclick")) e.preventDefault();
      this.host.handle(e, onPanel);
      return;
    }
    this.stamp(e);
    if (type === "keydown") this.told.set(key.code, { code: key.code, key: key.key, keyCode: key.keyCode, which: key.keyCode, bubbles: true, cancelable: true });
    if (type === "keyup") this.told.delete(key.code);
    const { pointerType, isPrimary = true, clientX, clientY } = pointer, now = () => ({ target: e.target!, init: { bubbles: true, cancelable: true, button, pointerId: id, pointerType, isPrimary, clientX, clientY } });
    if (type === "pointerdown") this.presses.set(`${id} ${button}`, now());
    if (type === "mousedown") this.clicks.set(button, now());
    // It is let go of where the game last saw it: the end of a drag is no click.
    if (press) for (const [key, { init }] of this.pressed(id)) if (this.held.has(id) && (type !== "pointerup" || init.button !== button)) Object.assign(init, { clientX, clientY }); else this.presses.delete(key);
    if (mouse) for (const { init } of this.clicks.values()) Object.assign(init, { clientX, clientY });
    if (type === "mouseup") this.clicks.delete(button);
    if (type.startsWith("touch")) for (const t of Array.from((e as TouchEvent).changedTouches)) if (type === "touchstart" || type === "touchmove") this.touchesTold.set(t.identifier, t); else this.touchesTold.delete(t.identifier);
    if (/^pointer(over|out)$/.test(type) && pointerType === "mouse") this.overTold = type === "pointerover" ? target as Element : null;
    if (type === "blur" && onWindow) { this.told.clear(); this.presses.clear(); this.clicks.clear(); }
  }

  /** What the game knows of a pointer. */
  private pressed(id: number) { return [...this.presses].filter(([, p]) => p.init.pointerId === id); }

  /** Whether an event of the running game is only the rest of what the player did in the pause. */
  private strange(e: Event, known: boolean): boolean {
    const { type } = e;
    if (type === "wheel") return this.rolling;
    if (/^touch(move|end|cancel)$/.test(type)) { const fingers = Array.from((e as TouchEvent).changedTouches); return fingers.length > 0 && !fingers.some(t => this.touchesTold.has(t.identifier)); }
    if (type === "pointerdown") this.rest = false;
    if (!this.rest || known || !/^(pointer|mouse)(move|up)$|click$|^contextmenu$/.test(type)) return false;
    // The click comes last. Without one, the first move with nothing down is the player's again.
    if (/click$|^contextmenu$/.test(type)) this.rest = false; else if (type.endsWith("move") && !this.held.size && !this.buttons) return this.rest = false;
    return true;
  }

  /** The game compares an event's time with its clock. */
  private stamp<T extends Event>(e: T): T { return Object.defineProperty(e, "timeStamp", { value: this.host.now(), configurable: true }); }

  pause() {
    this.paused = true;
    this.resized = false;
    for (const { el, id } of this.captured) if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id);
    this.captured.clear();
    const active = document.activeElement as HTMLElement | null;
    this.focused = active && active !== document.body && !this.panel()?.contains(active) ? active : this.before;
    this.before = null;
    this.locked = document.pointerLockElement;
    if (this.locked) document.exitPointerLock();
  }

  /** Tells the game what the player let go of meanwhile. Call it from the click or key that resumes, so a
   *  locked pointer can be locked again. */
  async resume() {
    const { locked, focused } = this, active = document.activeElement as HTMLElement | null;
    this.locked = this.focused = null;
    // Keys go to the focused element. Left in the note, they would never reach the game.
    if (active && this.panel()?.contains(active)) active.blur();
    if (focused && focused !== document.body && focused.isConnected && document.activeElement !== focused) focused.focus();
    let lost = false;
    if (locked) try { await locked.requestPointerLock(); } catch { lost = true; }
    this.paused = false;
    this.replaying = true;
    try {
      for (const [code, init] of [...this.told]) if (!this.down.has(code)) {
        this.told.delete(code);
        (document.activeElement ?? document).dispatchEvent(this.stamp(new KeyboardEvent("keyup", init)));
      }
      this.rest = [...this.held.keys()].some(id => !this.pressed(id).length);
      for (const [key, { target, init }] of [...this.presses]) if (!((this.held.get(init.pointerId!) ?? 0) & BITS[init.button!])) {
        this.presses.delete(key);
        target.dispatchEvent(this.stamp(new PointerEvent("pointerup", init)));
      }
      for (const [button, { target, init }] of [...this.clicks]) if (!(this.buttons & BITS[button])) {
        this.clicks.delete(button);
        target.dispatchEvent(this.stamp(new MouseEvent("mouseup", init)));
      }
      for (const [id, touch] of [...this.touchesTold]) if (!this.touches.has(id)) {
        this.touchesTold.delete(id);
        touch.target.dispatchEvent(this.stamp(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [...this.touchesTold.values()], changedTouches: [touch] })));
      }
      this.cross();
      if (lost) document.dispatchEvent(new Event("pointerlockchange"));
    } finally { this.replaying = false; }
  }

  /** Tells the game when the mouse is over something else than before the pause. */
  private cross() {
    const { over, overTold } = this, all = (el: Element | null) => { const out: Element[] = []; for (; el; el = el.parentElement) out.push(el); return out; };
    if (over === overTold) return;
    const left = all(overTold).filter(e => !all(over).includes(e)), entered = all(over).filter(e => !all(overTold).includes(e)).reverse();
    for (const [name, Kind] of [["pointer", PointerEvent], ["mouse", MouseEvent]] as const) {
      const send = (to: Element | null, type: string, relatedTarget: Element | null, bubbles = false) => to?.dispatchEvent(this.stamp(new Kind(name + type, { bubbles, relatedTarget, ...(name === "pointer" ? { pointerType: "mouse", pointerId: 1, isPrimary: true } : {}) })));
      send(overTold, "out", over, true);
      for (const e of left) send(e, "leave", over);
      send(over, "over", overTold, true);
      for (const e of entered) send(e, "enter", overTold);
    }
    this.overTold = over;
  }
}
