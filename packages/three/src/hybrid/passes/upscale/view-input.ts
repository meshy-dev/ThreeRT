// What the picture that an upscaler enlarges is drawn with, whoever draws it.
import type * as T from "three/webgpu";
import { context } from "three/tsl";
import { allowFragmentOutputs, flow, type Context, type GetFragmentOutput } from "../../../three-compat.ts";
import { TextureBias } from "../surfaces/texture-bias.ts";

function halton(i: number, b: number) {
  let f = 1, s = 0;
  while (i > 0) { f /= b; s += f * (i % b); i = Math.floor(i / b); }
  return s - 0.5;
}

/** Where in its pixels a frame takes its samples, from their middle. After `period` frames the places come again. */
export function subpixel(frame: number, period: number): [number, number] {
  const i = frame % period + 1;
  return [halton(i,2),halton(i,3)];
}

/** The frames until a pixel of the display has had eight samples. `enlarged` is the display over the input, a side. */
export const displayPeriod = (enlarged: number) => Math.floor(8 * enlarged ** 2);

/** Draws a raster view for a reconstruction outside the traced one: its textures have the detail of the display, and
 * `output` adds what the reconstruction reads to materials that write their own color. */
export class ViewInput {
  private readonly bias = new TextureBias();
  private readonly output: GetFragmentOutput;
  private outer?: Context;
  private version = -1;
  private inner?: Context;

  constructor(output: GetFragmentOutput) {
    allowFragmentOutputs();
    this.output = output;
  }

  draw<R>(renderer: T.WebGPURenderer, levels: number, run: () => R): R {
    const outer = renderer.contextNode;
    if (outer !== this.outer || outer.version !== this.version) {
      this.outer = outer;
      this.version = outer.version;
      this.inner = context({ ...flow(outer), getTextureBias: this.bias.getTextureBias, getFragmentOutput: this.output });
    }
    this.bias.begin(levels);
    renderer.contextNode = this.inner!;
    try {
      return run();
    } finally {
      renderer.contextNode = outer;
    }
  }
}
