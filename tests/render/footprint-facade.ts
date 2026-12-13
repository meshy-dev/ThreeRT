// FacadeMaterial's windows under a pixel's footprint: footprint-windows' street with the facade material (its
// windows laid out from the wall's bounds, their rooms a drawn pattern of desks, blinds and curtains). One ray a pixel
// against many: 0.27 (0.51 unfiltered). Many against eight times the resolution: 0.074 (0.021 unfiltered).
import { FacadeMaterial, Mesh, PlaneGeometry } from "@threert/scene";
import { camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/facade", features: ["material-library", "footprint", "emissive"], reference: "converged", temporal: false, spp: 64,
    metric: { kind: "radiance", region: [0.05, 0.15, 0.6, 0.75], expected: 0.5224, tolerance: 0.04 },
  prefiltered: { region: [0.05, 0.15, 0.6, 0.75], oneRay: 0.35, converged: 0.1 },
};

export default function () {
  const scene = sceneWithSky(0);
  const wall = new Mesh(new PlaneGeometry(240, 30), new FacadeMaterial({ groundHeight: 0, litChance: 0.6, brightness: 10, seed: 1 }));
  wall.rotation.y = Math.PI / 2;
  wall.position.set(-6, 15, -120);
  return result(scene, camera(scene, [0, 1.7, 0], [-6, 9, -70]), [wall]);
}
