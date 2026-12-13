// Rain rings under a pixel's footprint: footprint-puddles' ground in the rain, glossy all over, under a sky that is
// bright at the horizon. The rings are a tenth of a metre from crest to crest: beyond a few metres a pixel holds many,
// and its one ray would show the sky by whichever slope it met. They fade to flat water there, by the footprint's
// parts along the view. One ray a pixel against many: 0.051 (0.070 with the rings unfiltered; 0.052 with no rain at
// all, the glossy ground's own noise). Many against eight times the resolution: 0.015 (0.007 unfiltered; 0.040 with
// the footprint taken as round and as wide as it is long, which flattens rings a pixel still shows across the view).
import type { TestMeta } from "./lib.ts";
import { wetGround } from "./footprint-puddles.ts";

export const test: TestMeta = {
  id: "footprint/ripples", features: ["material-library", "footprint", "wetness"], reference: "converged", temporal: false, spp: 64, time: 3,
    metric: { kind: "radiance", region: [0.1, 0.37, 0.9, 0.78], expected: 0.241, tolerance: 0.04 },
  prefiltered: { region: [0.1, 0.37, 0.9, 0.78], oneRay: 0.06, converged: 0.03 },
};

export default function () {
  return wetGround(1);
}
