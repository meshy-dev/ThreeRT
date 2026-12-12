// compose/fog-scatter-stripes-live: fog-scatter-stripes in the real-time renderer at half the render scale, where the output is composed from guides of its own.
import def, { test as base } from "./fog-scatter-stripes.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "compose/fog-scatter-stripes-live", temporal: true, live: 240, scale: 0.5 };

export default def;
