// The Android local-project extension runs in the scene's JavaScriptCore realm.
// These retained nodes use PocketJS HostOps directly. No JS work on idle frames.
(() => {
  const { ui, ThreeRT } = globalThis;
  const prop = {
    width: 1, height: 2, position: 24, top: 25, left: 28,
    fill: 64, radius: 68, color: 96, font: 97, align: 98, lineHeight: 99,
  };
  const abgr = (rgb, opacity = 1) =>
    ((Math.round(255 * opacity) << 24) | ((rgb & 255) << 16) | (rgb & 0xff00) | ((rgb >>> 16) & 255)) >>> 0;
  function node(type, x, y, w, h) {
    const id = ui.createNode(type);
    ui.setProp(id, prop.position, 1);
    ui.setProp(id, prop.left, x);
    ui.setProp(id, prop.top, y);
    ui.setProp(id, prop.width, w);
    ui.setProp(id, prop.height, h);
    ui.insertBefore(1, id, 0);
    return {
      id,
      contains: (px, py) => px >= x && px < x + w && py >= y && py < y + h,
      // Keeps the size. A moved button is hit where it is drawn.
      moveTo(nx, ny) {
        x = nx; y = ny;
        ui.setProp(id, prop.left, x);
        ui.setProp(id, prop.top, y);
      },
      remove: () => ui.destroyNode(id),
    };
  }
  function panel(x, y, w, h, color, radius = 0, opacity = 1) {
    const box = node(0, x, y, w, h);
    box.setFill = (rgb, alpha = 1) => ui.setProp(box.id, prop.fill, abgr(rgb, alpha));
    box.setFill(color, opacity);
    if (radius) ui.setProp(box.id, prop.radius, radius);
    return box;
  }
  function label(x, y, w, h, text, slot = 2, color = 0xf5f4ef, center = false) {
    const box = node(1, x, y, w, h);
    ui.setProp(box.id, prop.font, slot);
    ui.setProp(box.id, prop.color, abgr(color));
    ui.setProp(box.id, prop.lineHeight, h);
    if (center) ui.setProp(box.id, prop.align, 1);
    box.setText = value => ui.setText(box.id, String(value));
    box.setText(text);
    return box;
  }

  const buttons = [];
  const captures = new Map();
  let input;
  // In touch mode (android/INPUT.md) a button is a plain tap target. Its controller button
  // still presses it, but a glyph would point at a controller the player has put down.
  const touch = () => globalThis.__boot?.input?.scheme === "touch";
  function button(x, y, width, key, text, activate, accent = 0xff995c) {
    const bg = panel(x, y, width, 52, 0x252936, 14, .96);
    const plain = touch();
    const disc = plain ? null : panel(x + 12, y + 12, 28, 28, accent, 14);
    const glyph = plain ? null : label(x + 12, y + 12, 28, 28, key.toUpperCase(), 1, 0x111522, true);
    const title = plain ? label(x + 12, y, width - 24, 52, text, 3, 0xf5f4ef, true)
      : label(x + 52, y, width - 60, 52, text, 3);
    const control = {
      key, activate, contains: bg.contains,
      highlight: down => bg.setFill(down ? 0x494e62 : 0x252936, .96),
    };
    buttons.unshift(control);
    return {
      setText: title.setText,
      remove() {
        const i = buttons.indexOf(control);
        if (i < 0) return;
        buttons.splice(i, 1);
        for (const [id, b] of captures) if (b === control) captures.delete(id);
        for (const node of [title, glyph, disc, bg]) node?.remove();
      },
    };
  }

  // A captured contact never turns into a scene drag. A second finger can still
  // control the scene. Activate on release inside, and cancel on interruption.
  globalThis.__inputEvent = event => {
    if (event.type === "suspend") {
      captures.clear();
      for (const b of buttons) b.highlight(false);
    } else if (event.type === "button") {
      const b = buttons.find(button => button.key === event.code);
      if (b) {
        b.highlight(event.down);
        if (event.down) b.activate();
        return;
      }
    } else if (event.type === "touch") {
      const { phase, id, x, y } = event;
      if (phase === "down") {
        const b = buttons.find(button => button.contains(x, y));
        if (b) captures.set(id, b);
      }
      const b = captures.get(id);
      if (b) {
        const inside = b.contains(x, y);
        const released = phase === "up" || phase === "cancel";
        b.highlight(inside && !released);
        if (released) captures.delete(id);
        if (phase === "up" && inside) b.activate();
        return;
      }
    }
    if (input) input(event);
  };

  ThreeRT.extensions.register({
    id: "pocket", slot: "custom",
    hooks: { panel, label, button, onInput(fn) { input = fn; } },
  });
})();
