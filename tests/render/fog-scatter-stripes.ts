// fog/scatter-sky's fog before a wall of stripes: Lambertian strips 0.6 m wide (about three pixels), albedo 0.9 and
// 0.1 in turn, across the whole view, 30 m away, and no light on them. The fog's light before them is what it is
// before any wall: the stripes do not show in it, nor does their albedo weigh on it. (Kept in the surface's
// signal, a live frame divided it by each sample's albedo, filtered that across the stripes and multiplied by the
// albedo again: the dark stripes' share, nine times the light's, was spread onto the bright ones.)
import { Mesh, PlaneGeometry, type Object3D } from "@threert/scene";
import { SKY, WALL, beforeWall, fogBefore } from "./fog-scatter-sky.ts";
import { lambert, type Region, type TestMeta } from "./lib.ts";

const R: Region = [0.3, 0.35, 0.7, 0.65];

export const test: TestMeta = {
  id: "fog/scatter-stripes", features: ["fog", "directional-light"], reference: "analytic", temporal: false,
  metric: { kind: "radiance", region: R, expected: SKY * beforeWall(R), tolerance: 0.04 },
  spp: 256,
};

export default function () {
  const strips: Object3D[] = [];
  const [bright, dark] = [lambert(0.9, "bright"), lambert(0.1, "dark")];
  for (let i = -40; i < 40; i++) {
    const s = new Mesh(new PlaneGeometry(0.6, 200), i & 1 ? bright : dark);
    s.name = `strip${i + 40}`;
    s.position.set((i + 0.5) * 0.6, 0, -WALL);
    strips.push(s);
  }
  return fogBefore(strips);
}
