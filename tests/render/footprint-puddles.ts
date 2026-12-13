// A puddle's shore under a pixel's footprint. Wet ground along the view under an even sky, matte where it is only damp
// and mirror water in the puddles: from six metres to twenty-five the footprint grows from a fraction of the finest
// shores to more than a whole puddle, and a pixel shows the part of its footprint that is under water. What many rays
// a pixel show must stay what the same ground shows at eight times the resolution: 0.059 here (0.009 with the shores
// unfiltered, which is the comparison's own noise; 0.18 with the footprint taken as round and as wide as it is long).
// The part under water is right in the mean (0.3 % over the region, 2 % at the far end). What is left is the two
// surfaces' one lobe: a pixel half water has the roughness between the two, not half a mirror, and that reflects less
// along the view: 5 % less light over the region than the unfiltered shores' 0.2904, 13 % at the far end. Hence the
// mean's wide tolerance. (One ray a pixel tells nothing here: the matte ground's own shading is noise at one.)
import { Mesh, PlaneGeometry, Scene, SkyColor, SkyGradient, SurfaceMaterial } from "@threert/scene";
import { camera, result, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "footprint/puddles", features: ["material-library", "footprint", "wetness"], reference: "converged", temporal: false, spp: 64,
  metric: { kind: "radiance", region: [0.1, 0.37, 0.9, 0.78], expected: 0.2904, tolerance: 0.07 },
  prefiltered: { region: [0.1, 0.37, 0.9, 0.78], converged: 0.09 },
};

/** Wet ground along the view. Without rain: matte where it is only damp, mirror water in its puddles, under an even
 *  sky. In the rain: glossy all over under a sky that is bright at the horizon, which the rings' slopes show. */
export function wetGround(rain: number) {
  const scene = new Scene();
  scene.environment = rain > 0 ? new SkyGradient({ zenith: [0.01, 0.015, 0.03], horizon: [1, 0.9, 0.8], ground: [0, 0, 0], intensity: 1 }) : new SkyColor(0xffffff, 1);
  scene.wetness = 1;
  scene.rain = rain;
  const mat = rain > 0
    ? new SurfaceMaterial({ color: [0, 0, 0], roughness: 0.3, wet: 1, puddles: { scale: 1.2, amount: 1 } })
    : new SurfaceMaterial({ color: [0, 0, 0], roughness: 1, wet: 0.3, puddles: { scale: 1.2, amount: 1 } });
  const ground = new Mesh(new PlaneGeometry(40, 80), mat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(0, 0, -38);
  return result(scene, camera(scene, [0, 1.7, 0], [0, 0, -12]), [ground]);
}

export default function () {
  return wetGround(0);
}
