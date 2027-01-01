// Public, renderer-local controls. The presenter can be armed at startup
// (--fsr-live) while both effects are off. No renderer or window restart.
export type RasterOptions = {
  upscaler: "off" | "fsr";
  renderScale: number;
  frameGeneration: boolean;
};

export type RasterSettings = {
  upscaler?: string;
  renderScale?: number;
  frameGeneration?: number;
  fsrLive?: number;
};

export class RasterOptionsState {
  private requested: RasterOptions;
  private readonly capabilities: number;

  constructor(settings: RasterSettings, flags: number) {
    this.capabilities = flags;
    this.requested = {
      upscaler: settings.upscaler === "fsr" && (flags & 1) ? "fsr" : "off",
      renderScale: Math.min(1, Math.max(.5, settings.renderScale ?? .75)),
      frameGeneration: !!(flags & 2) && !!settings.frameGeneration,
    };
  }

  get value(): Readonly<RasterOptions> { return this.requested; }

  get() {
    return { ...this.requested, upscalingAvailable: !!(this.capabilities & 1),
             frameGenerationAvailable: !!(this.capabilities & 2) };
  }

  set(update: Partial<RasterOptions>) {
    const next = { ...this.requested, ...update };
    if (next.upscaler !== "off" && next.upscaler !== "fsr") throw new TypeError("Expected off or fsr");
    if (typeof next.frameGeneration !== "boolean") throw new TypeError("Expected a boolean for frameGeneration");
    if (!Number.isFinite(next.renderScale) || next.renderScale < .5 || next.renderScale > 1)
      throw new RangeError("Expected a render scale from 0.5 to 1");
    if (next.upscaler === "fsr" && !(this.capabilities & 1)) throw new Error("FSR upscaling unavailable");
    if (next.frameGeneration && !(this.capabilities & 2))
      throw new Error("Frame generation unavailable. Start a supported raster window with --fsr-live");
    // All values validated first, including combined updates.
    this.requested = next;
    return this.get();
  }
}
