// Grime under a pixel's footprint: a wall along the view and the ground at its foot, rough metal with blotches (and
// the wall's streaks, seven to a blotch's width), under an even sky. Far along the wall a pixel holds whole streaks
// and blotches and shows the share of it they cover. What many rays a pixel show against the same at eight times the
// resolution: 0.048 (0.032 with the grime unfiltered, the comparison's own noise). (One ray a pixel tells nothing
// here: a rough surface's own shading is noise at one.)
import { Mesh, PlaneGeometry, SurfaceMaterial } from "@threert/scene";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/grime", features: ["material-library", "footprint"], reference: "converged", temporal: false, spp: 64,
    metric: { kind: "radiance", region: [0.05, 0.2, 0.6, 0.8], expected: 0.249, tolerance: 0.04 },
  prefiltered: { region: [0.05, 0.2, 0.6, 0.8], converged: 0.07 },
};

export default function () {
  const scene = sceneWithSky(1);
  const mat = () => new SurfaceMaterial({ color: [0.6, 0.6, 0.6], roughness: 1, metalness: 1, grime: { amount: 1, scale: 0.6 } });
  const wall = new Mesh(new PlaneGeometry(80, 12), mat());
  wall.rotation.y = Math.PI / 2;
  wall.position.set(-3, 6, -40);
  const ground = new Mesh(new PlaneGeometry(40, 80), mat());
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(17, 0, -40);
  return result(scene, camera(scene, [0, 1.7, 0], [-3, 3, -30]), [wall, ground]);
}
