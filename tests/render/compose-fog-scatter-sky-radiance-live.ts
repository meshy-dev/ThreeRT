// compose/fog-scatter-sky-radiance-live: fog-scatter-sky-radiance in the real-time renderer at half the render scale, where the output is composed from guides of its own.
import def, { test as base } from "./fog-scatter-sky-radiance.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "compose/fog-scatter-sky-radiance-live", temporal: true, live: 240, scale: 0.5 };

export default def;
