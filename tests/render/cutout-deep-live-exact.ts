// cutout/deep in the real-time renderer without `APPROX.cutoutDeep`: the ten cards are passed, as offline.
import def, { test as base } from "./cutout-deep.ts";
import { APPROX, type TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "cutout/deep-live-exact", temporal: true, live: 120, approx: APPROX.all & ~APPROX.cutoutDeep };

export default def;
