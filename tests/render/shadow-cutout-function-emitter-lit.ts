// shadow/cutout-function-emitter's point 1.1 m to the left, where the panel's light comes through the hole the
// card's function cuts: what the plane sends back there.
import def, { LEFT, LIT, test as base } from "./shadow-cutout-function-emitter.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "shadow/cutout-function-emitter-lit", metric: { kind: "radiance", region: LEFT, expected: LIT, tolerance: 0.03 } };

export default def;
