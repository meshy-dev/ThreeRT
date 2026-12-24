// Keeps the player's hands off the game while it is paused, and gives everything back on resume.
//
// The listeners below are the first on the window, in the capture phase, so they see every event before the game
// does and can keep it from the game. Events that belong to the tool's own panel never reach the game at all.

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

export class InputGate {
  paused = false;
  private readonly panel: () => Element | undefined;
  private readonly host: InputHost;
  private readonly hotkey: string;
  /** Keys and buttons the game believes are down, and those that really are. */
  private readonly told = new Map<string, KeyboardEventInit>();
  private readonly down = new Set<string>();
  private readonly buttonsTold = new Map<number, { target: EventTarget; init: PointerEventInit }>();
  private readonly buttonsDown = new Set<number>();
  /** The same for fingers on a screen. */
  private readonly touchesTold = new Map<number, Touch>();
  private touches = new Set<number>();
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
    const { captured } = this, capture = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function (id) { captured.add({ el: this, id }); capture.call(this, id); };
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
    if (type === "keydown") this.down.add(key.code);
    if (type === "keyup") this.down.delete(key.code);
    if (type === "pointerdown") this.buttonsDown.add(pointer.button);
    if (type === "pointerup") this.buttonsDown.delete(pointer.button);
    if (type === "pointercancel") this.buttonsDown.clear();
    if (type.startsWith("touch")) this.touches = new Set(Array.from((e as TouchEvent).touches, t => t.identifier));
    const target = e.target as Node | null, onWindow = isWindow(target), onPanel = !!target && !onWindow && !!this.panel()?.contains?.(target);
    if (type === "blur" && onWindow) { this.down.clear(); this.buttonsDown.clear(); }
    const typing = onPanel && (target as Element).getAttribute("data-act") === "note" && !!(target as HTMLInputElement).value;
    // Pressing the pause button takes the focus from the game before the click arrives.
    if (type === "pointerdown" && onPanel && !this.paused) this.before = document.activeElement as HTMLElement | null;
    if ((type === "keydown" || type === "keyup") && key.code === this.hotkey && !typing) {
      e.stopImmediatePropagation();
      if (type === "keydown" && !key.repeat && !again) this.host.toggle();
      return;
    }
    if (type === "pointermove" && !this.paused && !document.pointerLockElement) this.host.moved();
    if (this.paused || onPanel) {
      e.stopImmediatePropagation();
      // A link or a form of the paused game would load another page.
      if (!onPanel && (type === "click" || type === "auxclick")) e.preventDefault();
      this.host.handle(e, onPanel);
      return;
    }
    this.stamp(e);
    if (type === "keydown") this.told.set(key.code, { code: key.code, key: key.key, keyCode: key.keyCode, which: key.keyCode, bubbles: true, cancelable: true });
    if (type === "keyup") this.told.delete(key.code);
    if (type === "pointerdown") {
      this.buttonsTold.set(pointer.button, { target: e.target!, init: { bubbles: true, cancelable: true, button: pointer.button, pointerId: pointer.pointerId,
        pointerType: pointer.pointerType, isPrimary: true, clientX: pointer.clientX, clientY: pointer.clientY } });
    }
    if (type === "pointerup") this.buttonsTold.delete(pointer.button);
    if (type.startsWith("touch")) for (const t of Array.from((e as TouchEvent).changedTouches)) if (type === "touchstart") this.touchesTold.set(t.identifier, t); else if (type !== "touchmove") this.touchesTold.delete(t.identifier);
    if (type === "blur" && onWindow) { this.told.clear(); this.buttonsTold.clear(); }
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
      for (const [button, { target, init }] of [...this.buttonsTold]) if (!this.buttonsDown.has(button)) {
        this.buttonsTold.delete(button);
        target.dispatchEvent(this.stamp(new PointerEvent("pointerup", init)));
        target.dispatchEvent(this.stamp(new MouseEvent("mouseup", init)));
      }
      for (const [id, touch] of [...this.touchesTold]) if (!this.touches.has(id)) {
        this.touchesTold.delete(id);
        touch.target.dispatchEvent(this.stamp(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [...this.touchesTold.values()], changedTouches: [touch] })));
      }
      if (lost) document.dispatchEvent(new Event("pointerlockchange"));
    } finally { this.replaying = false; }
  }
}
