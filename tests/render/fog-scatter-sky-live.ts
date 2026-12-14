// fog/scatter-sky-live: fog-scatter-sky in the real-time renderer.
import def, { test as base } from "./fog-scatter-sky.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "fog/scatter-sky-live", temporal: true, live: 240 };

export default def;
