// upscale/lamps-parallax-live at half the render scale, where the output is composed from guides of its own (live.wgsl
// `Thin`): a lamp a guide saw is recorded with its distance and carried by the two cameras while the guides of the
// frames after miss it, so its light goes with it and not with the sky behind. Without the records the band beside
// the field's edge held 0.79 of the field's mean; with them 0.003, and the field in its slide has 1.10 of the lamps'
// light (held still 1.06; under the upscaler at this scale 0.33).
import type { TestMeta } from "./lib.ts";

export { default } from "./upscale-lamps-parallax-live.ts";

export const test: TestMeta = {
  id: "compose/lamps-parallax-live", features: ["dynamic-emission", "upscaler", "procedural"], reference: "analytic", temporal: true,
  // The field's edge ends 30.5 pixels left of the centre (u 0.309): b the field, a the sky beside it.
  metric: { kind: "ratio", a: [0.315, 0.3, 0.4, 0.7], b: [0.1, 0.3, 0.28, 0.7], expected: 0, tolerance: 0.1 },
  scale: 0.5,
  live: 60,
  note: "lamps a third of a pixel wide before the black sky, the camera sliding 1.4 pixels a frame: no light beside the field",
};
