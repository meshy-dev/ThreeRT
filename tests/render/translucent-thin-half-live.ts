// Translucency pass, particles thinner than a pixel, live at half the resolution: the lattice of streaks of
// translucent-thin.ts, 1.18 nits' worth of the region. Below full resolution the pass draws per traced pixel, of which
// a streak is a twentieth, and lays that over the output: a streak is drawn under a tent two traced pixels wide
// (particles.wgsl `pixel_wide`): 1.153 nits (1.225 with the streaks as they are: the lattice's luck).
import { type TestMeta } from "./lib.ts";
import { REGION, streaks } from "./translucent-thin.ts";

export const test: TestMeta = {
  id: "translucent/thin-half-live", features: ["particles", "translucency", "footprint"], reference: "analytic", temporal: true,
  metric: { kind: "radiance", region: REGION, expected: 1.18, tolerance: 0.03 },
  live: 30, scale: 0.5,
  note: "100 nits x the streaks' area in the region (each 6 mm x 0.5 m, one to 0.258 m2) / the region's: 1.18 nits",
};

export default function () {
  return streaks();
}
