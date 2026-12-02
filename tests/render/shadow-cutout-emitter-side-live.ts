// shadow/cutout-emitter-side in the real-time renderer as it ships: the panel's shadow rays ask the card's map
// (renderer/src/cutout.rs) where they meet it, and it says what the texture says there.
import def, { test as base } from "./shadow-cutout-emitter-side.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "shadow/cutout-emitter-side-live", temporal: true, live: 120 };

export default def;
