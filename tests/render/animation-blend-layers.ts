// Clips blended: a pose whose one layer is the clip "bend" at its end (the tip turned 90 degrees) at weight 0.5 has the
// file's pose for the other half, so the tip is turned 45. Where the strip's top is in the file's pose there is sky,
// and the turned half covers a patch that is sky both in the file's pose and with the tip turned all the way: the
// ratio of the two is 1 nit over the strip's own radiance. (At weight 0 or 1 the patch is sky: a ratio of 0.4 or 1.)
import { GLTFModel } from "@threert/scene";
import { animationView, BENT, MORPH_BLEND, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/blend-layers", features: ["skinning", "animation"], reference: "analytic", temporal: false,
  metric: { kind: "ratio", a: BENT.restTop, b: BENT.turned, expected: 2.6, tolerance: 0.4 },
  note: "the strip's radiance under a 1-nit sky: 0.38 nit (its base colour's luminance, 0.36, and its specular lobe)",
};

export default function () {
  const scene = sceneWithSky(1);
  return result(scene, animationView(scene), [new GLTFModel(MORPH_BLEND, { animation: { layers: [{ clip: "bend", time: 1, weight: 0.5 }] } })]);
}
