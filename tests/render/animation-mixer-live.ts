// A three.js mixer on a model, live: built in the file's pose, the model is posed from 0.08 s by an `AnimationMixer`
// whose one action is the clip "bend" held at its end at weight 0.5, so the engine blends it with the file's pose and
// the tip is turned 45 degrees: the picture of animation-blend-layers.ts (the same ratio), skinned in place. A mixer
// whose layers did not reach the engine leaves the file's pose (0.4); one whose weight did not, the full turn (1).
import { AnimationMixer, GLTFModel } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { animationView, BENT, MORPH_BLEND, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/mixer-live", features: ["skinning", "animation", "movable"], reference: "converged", temporal: true,
  metric: { kind: "ratio", a: BENT.restTop, b: BENT.turned, expected: 2.6, tolerance: 0.4 },
  live: 30,
  note: "animation-blend-layers.ts's pose, by a mixer's action (paused at the clip's end, weight 0.5)",
};

let mixer: AnimationMixer | null = null;

export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(1);
    const model = new GLTFModel(MORPH_BLEND);
    model.id = "model";
    model.movable = true;
    mixer = null;
    return result(scene, animationView(scene), [model]);
  },
  frame(f) {
    if (f.time < 0.08) return;
    if (!mixer) {
      mixer = new AnimationMixer(f.object("model") as GLTFModel);
      const bend = mixer.clipAction("bend")!;
      bend.play().setEffectiveWeight(0.5);
      bend.time = bend.getClip().duration;
      bend.paused = true;
    }
    mixer.update(f.dt);
  },
  handlers: {},
});
