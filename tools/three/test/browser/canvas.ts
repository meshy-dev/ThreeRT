// 2D canvases for a page model: what each was last filled with stands for its pixels.
export function canvases() {
  const bitmaps = new Map<number, { width: number; height: number; fill: number[]; style: number[]; version: number }>();
  let encoded = 0;
  const c2d: any = {
    create(width: number, height: number) { bitmaps.set(bitmaps.size + 1, { width, height, fill: [0, 0, 0, 0], style: [], version: 1 }); return bitmaps.size; },
    resize(id: number, width: number, height: number) { Object.assign(bitmaps.get(id)!, { width, height, fill: [0, 0, 0, 0] }).version++; },
    setFillColor(id: number, r: number, g: number, b: number, a: number) { bitmaps.get(id)!.style = [r, g, b, Math.round(a * 255)]; },
    fillRect(id: number) { const at = bitmaps.get(id)!; at.fill = at.style; at.version++; },
    version: (id: number) => bitmaps.get(id)?.version ?? 0,
    toDataURL() { encoded++; return "data:image/png;base64,AAAA"; },
  };
  c2d.fillRects = c2d.fill = c2d.fillRect;
  return {
    natives: { c2d: new Proxy(c2d, { get: (own, name) => own[name] ?? (() => 1) }) },
    encoded: () => encoded,
    /** What the host answers for a bitmap. */
    pixels(id: number) {
      const { width, height, fill } = bitmaps.get(id)!;
      return Buffer.alloc(width * height * 4, Buffer.from(fill));
    },
  };
}
