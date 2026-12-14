// WetGroundMaterial's rain rings under a pixel's footprint: flooded ground in the rain, seen from standing height from
// two metres to ten, under a sky that is bright at the horizon. Its rings are 5 and 7 cm from crest to crest: a pixel
// holds a third of one at the near end, where they show as they are, and several at the far end, where they have faded
// to flat water. One ray a pixel against many: 0.038 (0.18 unfiltered). Many against eight times the resolution:
// 0.061 (0.016 unfiltered): a ring half faded is not the ring a finer pixel shows, and flat water has no spread of
// slopes, so it is 3 % darker than the rings where the sky above is dark and as much brighter towards the horizon.
// The region's mean is the unfiltered rings' (0.0758).
import { DataTexture, Mesh, PlaneGeometry, Scene, SkyGradient, WetGroundMaterial } from "@threert/scene";
import { camera, result, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/wet-ground", features: ["material-library", "footprint", "wetness"], reference: "converged", temporal: false, spp: 64, time: 3,
  metric: { kind: "radiance", region: [0.1, 0.1, 0.9, 0.9], expected: 0.0758, tolerance: 0.04 },
  prefiltered: { region: [0.1, 0.1, 0.9, 0.9], oneRay: 0.06, converged: 0.085 },
};

export default function () {
  const scene = new Scene();
  scene.environment = new SkyGradient({ zenith: [0.01, 0.015, 0.03], horizon: [1, 0.9, 0.8], ground: [0, 0, 0], intensity: 1 });
  scene.wetness = 1;
  scene.rain = 1;
  const flooded = new DataTexture(1, 1, new Uint8Array([255, 255, 255, 255]), "linear");
  const ground = new Mesh(new PlaneGeometry(40, 80), new WetGroundMaterial({ color: [0.04, 0.04, 0.04], puddleMap: flooded }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(0, 0, -38);
  return result(scene, camera(scene, [0, 1.7, 0], [0, 0, -4]), [ground]);
}
