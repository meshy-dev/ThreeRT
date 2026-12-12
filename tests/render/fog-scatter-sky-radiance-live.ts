// fog/scatter-sky-radiance-live: fog-scatter-sky-radiance in the real-time renderer.
import def, { test as base } from "./fog-scatter-sky-radiance.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-sky-radiance-live", temporal: true, live: 240 };

export default def;
