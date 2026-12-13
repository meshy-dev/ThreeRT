// Translucency pass, particles thinner than a pixel, live: the lattice of streaks a tenth of a pixel wide of
// translucent-thin.ts, 1.18 nits' worth of the region. Live the pass has one ray a pixel, through its middle, which
// finds a streak or misses it: the lit pixels are as bright as the streak, and how many there are is the lattice's
// luck (1.292 nits here). So a particle thinner than a pixel is drawn as a pixel shows it under a tent two pixels wide
// (particles.wgsl `pixel_wide`): of every row a streak crosses, the two pixels beside its line share what it covers
// of one (10.06 nits between them, each row; 1.165 over the region, where the streaks' ends are still found or
// missed).
import { type TestMeta } from "./lib.ts";
import { REGION, streaks } from "./translucent-thin.ts";

export const test: TestMeta = {
  id: "translucent/thin-live", features: ["particles", "translucency", "footprint"], reference: "analytic", temporal: true,
  metric: { kind: "radiance", region: REGION, expected: 1.18, tolerance: 0.03 },
  live: 30,
  note: "100 nits x the streaks' area in the region (each 6 mm x 0.5 m, one to 0.258 m2) / the region's: 1.18 nits",
};

export default function () {
  return streaks();
}
