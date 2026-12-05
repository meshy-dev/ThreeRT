// cache/slit in the real-time renderer: adaptive crevice sub-voxels (`lvl0 - 2`, 1.56 cm) plus surface-tangent
// bilinear filtering resolve the steep sky falloff down the 2 cm slit to 6.18 against the 5.97 offline reference
// (previously 6.82 under fixed 6.25 cm nearest-voxel lookups), without SIMD-divergent ray continuation in `main`.
import def, { test as base } from "./cache-slit.ts";
import type { TestMeta } from "./lib.ts";

export const test: TestMeta = { ...base, id: "cache/slit-live", metric: { ...base.metric, expected: 6.18, tolerance: 0.04 }, temporal: true, live: 240 };

export default def;
