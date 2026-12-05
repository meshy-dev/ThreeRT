// cutout/deep in the real-time renderer as it ships: of the cutouts a ray that sees meets the eighth stands
// whole (`APPROX.cutoutDeep`), so behind ten cards the floor's glow is not seen: the eighth card, black, which no
// light reaches from above.
import def, { test as base } from "./cutout-deep.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "cutout/deep-live", metric: { ...base.metric, expected: 0 }, temporal: true, live: 120 };

export default def;
