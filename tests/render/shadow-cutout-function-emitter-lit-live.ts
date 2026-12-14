// shadow/cutout-function-emitter-lit in the real-time renderer as it ships.
import def, { test as base } from "./shadow-cutout-function-emitter-lit.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "shadow/cutout-function-emitter-lit-live", temporal: true, live: 120 };

export default def;
