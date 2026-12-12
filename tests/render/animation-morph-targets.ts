// Morph targets: the blob with its target "lift" at weight 1 (the pose's own; the file has 0.5) is raised 0.3 m and
// leans. Below it, where its lower part is at the file's weight, there is sky; a patch inside the lifted blob shows
// the blob: the ratio is 1 nit over the blob's own radiance. (At the file's weight the lower region is the blob and
// the patch half sky: about 0.6.)
import { GLTFModel } from "@threert/scene";
import { animationView, LIFTED, MORPH_BLEND, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/morph-targets", features: ["animation", "morph"], reference: "analytic", temporal: false,
  metric: { kind: "ratio", a: LIFTED.below, b: LIFTED.inside, expected: 2.6, tolerance: 0.4 },
  note: "the blob's radiance under a 1-nit sky: 0.38 nit (its base colour's luminance, 0.35, and its specular lobe)",
};

export default function () {
  const scene = sceneWithSky(1);
  return result(scene, animationView(scene), [new GLTFModel(MORPH_BLEND, { animation: { morphs: { blob: [1] } } })]);
}
