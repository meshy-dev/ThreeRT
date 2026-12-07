// Input from the host, as the web delivers it: Pointer Events, Touch Events, the mouse events and
// `click` a tap produces, wheel, keys, and text from the system keyboard (IME composition included).
//
// Targets: a pointer goes to the element that captured it (setPointerCapture), else to the screen
// canvas (dom.ts), and bubbles to body → html → document → window. Keys and text go to the
// focused element (document.activeElement, the body by default).
//
// Hosts call `__rt.pointer`, `__rt.wheel`, `__rt.key` and `__rt.text` (index.ts).
import { CompositionEvent, Event, InputEvent, KeyboardEvent, MouseEvent, PointerEvent, UIEvent, WheelEvent } from "./events.ts";
import { captureTarget, doc, releaseCapture, screenElement, type Element } from "./dom.ts";

const g = globalThis as any;

// ---------------------------------------------------------------- Touch Events

export class Touch {
  readonly identifier: number; readonly target: any;
  readonly clientX: number; readonly clientY: number; readonly pageX: number; readonly pageY: number;
  readonly screenX: number; readonly screenY: number;
  readonly radiusX: number; readonly radiusY: number; readonly rotationAngle = 0; readonly force: number;
  constructor(init: { identifier: number; target: any; clientX?: number; clientY?: number; screenX?: number; screenY?: number; pageX?: number; pageY?: number; radiusX?: number; radiusY?: number; force?: number }) {
    this.identifier = init.identifier; this.target = init.target;
    this.clientX = init.clientX ?? 0; this.clientY = init.clientY ?? 0;
    this.pageX = init.pageX ?? this.clientX; this.pageY = init.pageY ?? this.clientY;
    this.screenX = init.screenX ?? this.clientX; this.screenY = init.screenY ?? this.clientY;
    this.radiusX = init.radiusX ?? 1; this.radiusY = init.radiusY ?? 1; this.force = init.force ?? 0;
  }
}

export class TouchList extends Array<Touch> {
  item(i: number) { return this[i] ?? null; }
  identifiedTouch(id: number) { return this.find((t) => t.identifier === id) ?? null; }
}
const list = (ts: Touch[]) => { const l = new TouchList(); l.push(...ts); return l; };

export class TouchEvent extends UIEvent {
  readonly touches: TouchList; readonly targetTouches: TouchList; readonly changedTouches: TouchList;
  readonly altKey = false; readonly ctrlKey = false; readonly metaKey = false; readonly shiftKey = false;
  constructor(type: string, init: any = {}) {
    super(type, init);
    this.touches = list(init.touches ?? []); this.targetTouches = list(init.targetTouches ?? []); this.changedTouches = list(init.changedTouches ?? []);
  }
}

// ---------------------------------------------------------------- pointers

interface Active { id: number; x: number; y: number; startX: number; startY: number; startT: number; type: string; target: Element; moved: boolean; touch: Touch }
const active = new Map<number, Active>();
let primary = -1;
let mods = 0;
const modInit = () => ({ metaKey: !!(mods & 1), ctrlKey: !!(mods & 2), altKey: !!(mods & 4), shiftKey: !!(mods & 8) });

/** the tap slop: past this many CSS px a touch is a drag, not a click */
const SLOP = 10;
const TAP_MS = 800;

function fire(target: any, e: Event) {
  target.dispatchEvent(e);
  return !e.defaultPrevented;
}

/**
 * A pointer changed. `kind`: "down" | "move" | "up" | "cancel"; `type`: "touch" | "mouse" | "pen";
 * x/y in CSS px; `button` (0 left, 1 middle, 2 right) for down/up; `buttons` held now (mouse).
 */
export function pointer(kind: string, id: number, x: number, y: number, pressure: number, type: string, button: number, buttons: number) {
  const touch = type === "touch" || type === "pen";
  let a = active.get(id);
  if (kind === "down") {
    if (a) active.delete(id);
    if (touch && active.size === 0) primary = id;
    const target = screenElement();
    a = { id, x, y, startX: x, startY: y, startT: g.performance.now(), type, target, moved: false, touch: new Touch({ identifier: id, target, clientX: x, clientY: y, force: pressure }) };
    if (touch) active.set(id, a);
  } else if (!a) {
    if (touch) return;
    // mouse hover / up without a recorded down
    a = { id, x, y, startX: x, startY: y, startT: 0, type, target: screenElement(), moved: true, touch: new Touch({ identifier: id, target: screenElement(), clientX: x, clientY: y }) };
  }
  a.x = x; a.y = y;
  if (Math.hypot(x - a.startX, y - a.startY) > SLOP) a.moved = true;
  const target = captureTarget(id) ?? a.target;
  const isPrimary = touch ? id === primary : true;
  const held = touch ? (kind === "up" || kind === "cancel" ? 0 : 1) : buttons;
  const pe = (t: string, cancelable = true) => new PointerEvent(t, {
    bubbles: true, cancelable, composed: true, pointerId: id, pointerType: type, isPrimary,
    clientX: x, clientY: y, screenX: x, screenY: y, button: kind === "move" ? -1 : button, buttons: held,
    pressure: held ? (pressure > 0 ? pressure : 0.5) : 0, ...modInit(),
  });

  if (kind === "down") {
    fire(target, pe("pointerdown"));
    if (!touch) fire(target, new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, button, buttons, ...modInit() }));
  } else if (kind === "move") {
    fire(target, pe("pointermove"));
    if (!touch) fire(target, new MouseEvent("mousemove", { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, buttons, ...modInit() }));
  } else if (kind === "up") {
    fire(target, pe("pointerup"));
    if (!touch) {
      fire(target, new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, button, buttons, ...modInit() }));
      if (!a.moved && button === 0) fire(target, new MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, button, ...modInit() }));
      if (button === 2) fire(target, new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button }));
    }
    releaseCapture(id);
  } else if (kind === "cancel") {
    fire(target, pe("pointercancel", false));
    releaseCapture(id);
  }

  if (!touch) return;
  // Touch Events, and the compatibility mouse events + click a tap produces
  a.touch = new Touch({ identifier: id, target: a.target, clientX: x, clientY: y, force: pressure });
  const changed = [a.touch];
  if (kind === "up" || kind === "cancel") active.delete(id);
  const touches = [...active.values()].map((t) => t.touch);
  const type2 = kind === "down" ? "touchstart" : kind === "move" ? "touchmove" : kind === "up" ? "touchend" : "touchcancel";
  const te = new TouchEvent(type2, { bubbles: true, cancelable: kind !== "cancel", composed: true, touches, targetTouches: touches.filter((t) => t.target === a!.target), changedTouches: changed });
  const notPrevented = fire(a.target, te);
  if (kind === "up" && notPrevented && !a.moved && id === primary && g.performance.now() - a.startT < TAP_MS) {
    const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, button: 0 };
    fire(target, new MouseEvent("mousemove", init));
    fire(target, new MouseEvent("mousedown", { ...init, buttons: 1 }));
    fire(target, new MouseEvent("mouseup", init));
    fire(target, new MouseEvent("click", init));
  }
  if (active.size === 0) primary = -1;
}

export function wheel(x: number, y: number, dx: number, dy: number, lines: number) {
  const target = screenElement();
  fire(target, new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaX: dx, deltaY: dy, deltaMode: lines ? 1 : 0, ...modInit() }));
}

/** modifier keys held: bit 0 meta, 1 ctrl, 2 alt, 3 shift */
export function modifiers(m: number) { mods = m | 0; }

/** `type` "keydown" | "keyup"; `key` a KeyboardEvent.key ("a", "Enter", "ArrowLeft"…) */
export function key(type: string, k: string, code: string, m: number, repeat: boolean) {
  mods = m | 0;
  const target = doc.activeElement ?? doc.body;
  fire(target, new KeyboardEvent(type, { bubbles: true, cancelable: true, key: k, code: code || codeFor(k), repeat, ...modInit() }));
}

function codeFor(k: string) {
  if (k.length === 1) {
    if (/[a-z]/i.test(k)) return "Key" + k.toUpperCase();
    if (/[0-9]/.test(k)) return "Digit" + k;
    if (k === " ") return "Space";
  }
  return k;
}

/**
 * Text from the system keyboard. `kind`: "commit" (text entered), "compose" (IME preedit `text`),
 * "compose-end", "backspace", "enter". Dispatched as the web does (composition events,
 * `beforeinput` / `input` with `data`), plus key events for Backspace and Enter.
 */
export function text(kind: string, data: string) {
  const target = doc.activeElement ?? doc.body;
  const IE = InputEvent, CE = CompositionEvent;
  switch (kind) {
    case "commit":
      if (composing) { composing = false; fire(target, new CE("compositionend", { bubbles: true, data })); }
      fire(target, new IE("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data }));
      fire(target, new IE("input", { bubbles: true, inputType: "insertText", data }));
      break;
    case "compose":
      if (!composing) { composing = true; fire(target, new CE("compositionstart", { bubbles: true, data: "" })); }
      fire(target, new CE("compositionupdate", { bubbles: true, data }));
      fire(target, new IE("input", { bubbles: true, inputType: "insertCompositionText", data, isComposing: true }));
      break;
    case "compose-end":
      if (composing) { composing = false; fire(target, new CE("compositionend", { bubbles: true, data: "" })); }
      break;
    case "backspace":
      key("keydown", "Backspace", "Backspace", mods, false);
      fire(target, new IE("beforeinput", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
      fire(target, new IE("input", { bubbles: true, inputType: "deleteContentBackward" }));
      key("keyup", "Backspace", "Backspace", mods, false);
      break;
    case "enter":
      key("keydown", "Enter", "Enter", mods, false);
      fire(target, new IE("beforeinput", { bubbles: true, cancelable: true, inputType: "insertLineBreak" }));
      key("keyup", "Enter", "Enter", mods, false);
      break;
  }
}
let composing = false;

export const globals = { Touch, TouchList, TouchEvent };
