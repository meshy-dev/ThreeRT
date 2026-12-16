// Steering from a controller or from touch.
//
// The shell tells the game how this device plays it (threert.json `input`).
// With a touchscreen and no controller the scheme is "touch" and the game
// draws its own stick. A controller works whatever the scheme. Actions are
// HUD buttons (see main.ts): a button bound to "a" is pressed by a tap on it
// and by the controller's A, so it needs no code here.

export interface Steering {
  /** -1…1 on each axis, y down the screen. Never longer than 1. */
  readonly x: number;
  readonly y: number;
  /** True when the game should show its touch controls. */
  readonly touch: boolean;
}

const STICK = { x: 150, y: 410, radius: 70, knob: 26 };

export function createSteering(hud: PocketHooks): Steering {
  const input = typeof __boot === "undefined" ? undefined : __boot?.input;
  const touch = (input?.scheme ?? input?.mode) === "touch";
  const pad = { x: 0, y: 0 }, held = new Set<string>(), finger = { id: -1, x: 0, y: 0 };
  const out = { x: 0, y: 0, touch };

  // The touch stick: a ring, and a knob that follows the thumb inside it.
  const { x: cx, y: cy, radius: r, knob: k } = STICK;
  if (touch) hud.panel(cx - r, cy - r, r * 2, r * 2, 0xf3e7c9, r, 0.14);
  const knob = touch ? hud.panel(cx - k, cy - k, k * 2, k * 2, 0xf3e7c9, k, 0.55) : undefined;

  function update() {
    let x = pad.x, y = pad.y;
    if (held.has("left")) x = -1; else if (held.has("right")) x = 1;
    if (held.has("up")) y = -1; else if (held.has("down")) y = 1;
    if (finger.id >= 0) { x = finger.x; y = finger.y; }
    const length = Math.hypot(x, y);
    // A small dead zone, and never faster on a diagonal.
    const scale = length < 0.15 ? 0 : Math.min(1, length) / length;
    out.x = x * scale;
    out.y = y * scale;
    knob?.moveTo(cx - k + finger.x * r, cy - k + finger.y * r);
  }

  hud.onInput(event => {
    switch (event.type) {
      case "axis": pad.x = event.lx; pad.y = event.ly; break;
      case "button": if (event.down) held.add(event.code); else held.delete(event.code); break;
      case "touch": {
        // The left half of the screen is the stick, wherever the thumb lands.
        if (event.phase === "down" && finger.id < 0 && event.x < 480) finger.id = event.id;
        if (event.id !== finger.id) break;
        if (event.phase === "up" || event.phase === "cancel") { finger.id = -1; finger.x = finger.y = 0; break; }
        let dx = (event.x - cx) / r, dy = (event.y - cy) / r;
        const length = Math.hypot(dx, dy);
        if (length > 1) { dx /= length; dy /= length; }
        finger.x = dx; finger.y = dy;
        break;
      }
      case "suspend": pad.x = pad.y = 0; held.clear(); finger.id = -1; finger.x = finger.y = 0; break;
    }
    update();
  });
  return out;
}
