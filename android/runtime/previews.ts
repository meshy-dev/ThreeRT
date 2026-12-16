// A large 2D result card is often drawn once, converted to a Blob and
// attached to the HUD. Mirror the visible canvas locally, independently
// of the Blob callback. Never poll or read the window's GPU surface.
type Canvas = HTMLCanvasElement & { _kind?: string; __trtKey?: number; __trtStage?: boolean; __trtGpuDirty?: boolean; _context?: any };

export const widgetPixels = 256 * 256;
const eligible2d = (c: Canvas) => c._kind === "2d" && c.width * c.height > widgetPixels;
const eligibleGpu = (c: Canvas) => c._kind === "webgpu" && !c.__trtStage;

function sampleSignature(width: number, height: number, data: Uint8Array): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  const cols = 32, rows = 16;
  for (let r = 0; r < rows; r++) {
    const y = Math.min(height - 1, Math.floor(((r + 0.5) * height) / rows));
    const rowOff = y * width * 4;
    for (let col = 0; col < cols; col++) {
      const x = Math.min(width - 1, Math.floor(((col + 0.5) * width) / cols));
      const idx = rowOff + x * 4;
      const word = (data[idx] | (data[idx + 1] << 8) | (data[idx + 2] << 16) | (data[idx + 3] << 24)) >>> 0;
      h1 = Math.imul(h1 ^ word, 0x01000193) >>> 0;
      h2 = (Math.imul(h2 + word, 0x85ebca6b) ^ (h1 >>> 13)) >>> 0;
    }
  }
  return `${width}x${height}:${h1.toString(16)}:${h2.toString(16)}`;
}

export class CanvasPreviews {
  private cards = new WeakMap<Canvas, [number, number]>();
  private sent = new WeakSet<Canvas>();
  private queue = new Set<Canvas>();
  private liveGpu = new Set<Canvas>();
  private gpuSignatures = new WeakMap<Canvas, string>();

  get pending() { return this.queue.size !== 0; }

  hasDirtyGpu() {
    for (const c of this.liveGpu) {
      if (!c.isConnected) { this.liveGpu.delete(c); continue; }
      if (c.__trtGpuDirty && c.__trtKey && c.width > 1 && c.height > 1) return true;
    }
    return false;
  }

  watchGpu(c: Canvas) {
    if (eligibleGpu(c)) this.liveGpu.add(c);
  }

  mark(c: Canvas) {
    if (!eligible2d(c)) return;
    this.cards.set(c, [c.width, c.height]);
    this.sent.delete(c);
    this.attach(c);
  }

  attach(c: Canvas) {
    if (eligibleGpu(c)) {
      this.liveGpu.add(c);
      return;
    }
    if (c.isConnected && c.__trtKey && this.cards.has(c) && !this.sent.has(c)) this.queue.add(c);
  }

  // A newly created HUD needs the still-visible result again.
  reset() {
    this.sent = new WeakSet();
    this.gpuSignatures = new WeakMap();
    for (const c of this.liveGpu) if (c.isConnected) c.__trtGpuDirty = true;
  }

  take(images: Array<[number, string]>) {
    for (const c of this.queue) {
      this.queue.delete(c);
      if (!c.isConnected || !c.__trtKey || !eligible2d(c)) continue;
      const size = this.cards.get(c);
      if (!size || size[0] !== c.width || size[1] !== c.height) continue;
      this.sent.add(c);
      // One image per HUD tick. Limit pixels and the encoded bridge payload.
      const scale = Math.min(1, 448 / Math.max(c.width, c.height),
        Math.sqrt((336 * 448) / (c.width * c.height)));
      try {
        const out = c.ownerDocument.createElement("canvas");
        out.width = Math.max(1, Math.round(c.width * scale));
        out.height = Math.max(1, Math.round(c.height * scale));
        const ctx = out.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(c, 0, 0, out.width, out.height);
        const data = out.toDataURL("image/png");
        if (data.length < 840_000 && data.startsWith("data:image/png;base64,")) images.push([c.__trtKey, data]);
      } catch {
        // Failure to preview a canvas must not block the rest of the HUD.
      }
      return;
    }
  }

  takeGpu(images: Array<[number, string]>) {
    for (const c of this.liveGpu) {
      if (!c.isConnected) { this.liveGpu.delete(c); continue; }
      if (!c.__trtKey || !c.__trtGpuDirty || c.width < 2 || c.height < 2) continue;
      c.__trtGpuDirty = false;
      try {
        const snap = c._context?._readPixelsForExport?.();
        if (!snap || snap.width < 2 || snap.height < 2 || !(snap.data instanceof Uint8Array)) continue;
        const sig = sampleSignature(snap.width, snap.height, snap.data);
        if (this.gpuSignatures.get(c) === sig) continue;
        this.gpuSignatures.set(c, sig);
        const scale = Math.min(1, 640 / Math.max(snap.width, snap.height),
          Math.sqrt((640 * 360) / (snap.width * snap.height)));
        const out = c.ownerDocument.createElement("canvas");
        out.width = Math.max(1, Math.round(snap.width * scale));
        out.height = Math.max(1, Math.round(snap.height * scale));
        const ctx = out.getContext("2d");
        if (!ctx) return;
        const cachedSource = { width: snap.width, height: snap.height, _context: { _readPixelsForExport: () => snap } };
        ctx.drawImage(cachedSource as any, 0, 0, out.width, out.height);
        const data = out.toDataURL("image/png");
        if (data.length < 840_000 && data.startsWith("data:image/png;base64,")) {
          images.push([c.__trtKey, data]);
          return;
        }
      } catch {
        // Failure to preview a secondary WebGPU canvas must not block the HUD.
      }
    }
  }
}
