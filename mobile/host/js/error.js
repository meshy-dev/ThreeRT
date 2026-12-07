// ThreeRT shell: the error screen. Defines __threertShowError(message) (the host calls it when the
// app's bundle throws while loading) and shows __threertError at once if the host set it (a page
// that failed to load). Drawn with Canvas 2D and put on the screen through WebGPU, so it needs
// nothing but the runtime.
(() => {
  const g = globalThis;
  let shown = false;
  g.__threertShowError = async (message) => {
    if (shown) return;
    shown = true;
    const msg = String(message ?? "Error");
    const dpr = g.devicePixelRatio || 1, w = g.innerWidth || 390, h = g.innerHeight || 844;
    const safe = (g.ThreeRT && g.ThreeRT.safeArea) || { top: 0, left: 0, right: 0, bottom: 0 };
    const pic = new g.OffscreenCanvas(Math.round(w * dpr), Math.round(h * dpr));
    const c = pic.getContext("2d");
    c.scale(dpr, dpr);
    c.fillStyle = "#2a0f12";
    c.fillRect(0, 0, w, h);
    const x = 20 + (safe.left || 0), maxW = w - 40 - (safe.left || 0) - (safe.right || 0);
    let y = Math.max(56, (safe.top || 0) + 24);
    c.fillStyle = "#ff8a8a";
    c.font = "600 20px -apple-system, system-ui, sans-serif";
    c.fillText("This app stopped", x, y);
    y += 30;
    c.fillStyle = "#f4dede";
    c.font = "14px ui-monospace, Menlo, monospace";
    for (const para of msg.split("\n")) {
      let line = "";
      for (const word of para.split(/(\s+)/)) {
        if (line && c.measureText(line + word).width > maxW) { c.fillText(line, x, y); y += 19; line = word.trimStart(); }
        else line += word;
        if (y > h - 60) break;
      }
      if (line) { c.fillText(line, x, y); y += 19; }
      if (y > h - 60) break;
    }
    c.fillStyle = "#c79a9a";
    c.font = "13px -apple-system, system-ui, sans-serif";
    c.fillText(g.__threertDev ? "Saving a file reloads the app." : "", x, h - 32 - (safe.bottom || 0));
    try {
      const adapter = await g.navigator.gpu.requestAdapter();
      const device = await adapter.requestDevice();
      const canvas = g.document.createElement("canvas");
      g.document.body.appendChild(canvas);
      canvas.width = pic.width; canvas.height = pic.height;
      const ctx = canvas.getContext("webgpu");
      ctx.configure({ device, format: g.navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque", usage: g.GPUTextureUsage.RENDER_ATTACHMENT | g.GPUTextureUsage.COPY_DST });
      const draw = () => {
        device.queue.copyExternalImageToTexture({ source: pic }, { texture: ctx.getCurrentTexture() }, [pic.width, pic.height]);
      };
      g.requestAnimationFrame(draw);
      g.addEventListener("resize", () => g.requestAnimationFrame(draw));
    } catch (e) {
      console.error("error screen:", e);
    }
  };
  if (g.__threertError !== undefined) g.__threertShowError(g.__threertError);
})();
