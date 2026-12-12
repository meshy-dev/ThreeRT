// fog/scatter-sky's light before the sky itself: 4 lux scattered evenly, 4 / (4 pi) nits.
import def, { SKY, test as base } from "./fog-scatter-sky.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-sky-radiance", metric: { kind: "radiance", region: [0.65, 0.4, 0.85, 0.6], expected: SKY, tolerance: 0.03 }, note: undefined };

export default def;
