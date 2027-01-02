// What a game asks of its raster view. Each setting is a request: where the host cannot serve it, the view is drawn as it
// would be without, and the two `Available` fields say so. A game sets the same on every device.
export type RasterOptions = {
  /** `auto` is the upscaler the host has. */
  upscaler: "off" | "auto" | "fsr";
  /** The input of the upscaler over the display, a side. */
  renderScale: number;
  /** Shows a picture the GPU makes up between every two that the game draws. */
  frameGeneration: boolean;
};

export type RasterSettings = {
  upscaler?: string;
  renderScale?: number;
  frameGeneration?: number;
};

export const UPSCALING = 1, GENERATION = 2;

export class RasterOptionsState {
  private requested: RasterOptions;
  private refused = 0;
  private readonly capabilities: () => number;

  /** `capabilities` can change: the presenter is there once the window is, after the first lines of the page have run. */
  constructor({ upscaler, renderScale, frameGeneration }: RasterSettings, capabilities: () => number) {
    this.capabilities = capabilities;
    this.requested = {
      upscaler: upscaler === "fsr" || upscaler === "auto" ? upscaler : "off",
      renderScale: renderScale ?? 2/3,
      frameGeneration: !!frameGeneration,
    };
  }

  private has(effect: number) { return !!(this.capabilities() & ~this.refused & effect); }

  /** The scale of the input now, or 0 without an upscaler. */
  get scale() { return this.requested.upscaler !== "off" && this.has(UPSCALING) ? this.requested.renderScale : 0; }

  get generates() { return this.requested.frameGeneration && this.has(GENERATION); }

  /** The host could not do after all what it offered. */
  refuse(effects: number) { this.refused |= effects; }

  get() {
    return { ...this.requested, upscalingAvailable: this.has(UPSCALING), frameGenerationAvailable: this.has(GENERATION) };
  }

  /** Changes all that is given, or nothing if one of the values is wrong. */
  set(update: Partial<RasterOptions>) {
    const next = { ...this.requested, ...update };
    if (!["off", "auto", "fsr"].includes(next.upscaler)) throw new TypeError("Expected off, auto or fsr as the upscaler");
    if (typeof next.frameGeneration !== "boolean") throw new TypeError("Expected a boolean for frameGeneration");
    if (!(next.renderScale >= 1/3 && next.renderScale <= 1)) throw new RangeError("Expected a render scale from 1/3 to 1");
    this.requested = next;
    return this.get();
  }
}
