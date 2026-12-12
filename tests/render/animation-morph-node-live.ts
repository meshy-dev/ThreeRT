// A morph target's influence set by scene code, live: the model's node "blob" as an object has
// `morphTargetInfluences` (three.js's, by `morphTargetDictionary`); from 0.08 s the frame script sets "lift" to 1, and
// the engine morphs the blob in place: the picture of animation-morph-targets.ts (the same ratio). An influence that
// did not reach the engine leaves the file's 0.5 (about 0.6).
import { GLTFModel, type Object3D } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { animationView, LIFTED, MORPH_BLEND, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/morph-node-live", features: ["animation", "morph", "movable"], reference: "converged", temporal: true,
  metric: { kind: "ratio", a: LIFTED.below, b: LIFTED.inside, expected: 2.6, tolerance: 0.4 },
  live: 30,
  note: "animation-morph-targets.ts's pose, by the node's own influences",
};

export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(1);
    const model = new GLTFModel(MORPH_BLEND);
    model.id = "model";
    model.movable = true;
    return result(scene, animationView(scene), [model]);
  },
  frame(f) {
    if (f.time < 0.08) return;
    const blob = (f.object("model") as GLTFModel).getObjectByName("blob") as Object3D & { morphTargetInfluences: number[]; morphTargetDictionary: Record<string, number> };
    blob.morphTargetInfluences[blob.morphTargetDictionary.lift!] = 1;
  },
  handlers: {},
});
