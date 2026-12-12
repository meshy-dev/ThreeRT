// fog/scatter-stripes-live: fog-scatter-stripes in the real-time renderer.
import def, { test as base } from "./fog-scatter-stripes.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-stripes-live", temporal: true, live: 240 };

export default def;
