// upscale/marching-bars-clock-live at half the render scale, where the output is composed from guides of its own
// (live.wgsl `gcompose`, `gupscale`).
import type { TestMeta } from "./lib.ts";

export { default } from "./upscale-marching-bars-clock-live.ts";

export const test: TestMeta = {
  id: "compose/marching-bars-clock-live", features: ["dynamic-emission", "material-function", "upscaler"], reference: "analytic", temporal: true,
  metric: { kind: "ratio", a: [0.24, 0.3, 0.41, 0.7], b: [0.5, 0.3, 0.64, 0.7], expected: 0, tolerance: 0.00005 },
  scale: 0.5,
  live: 90,
  note: "bars of light the clock moves 3 pixels a frame over a still wall: the wall a bar has left, over the bar",
};
