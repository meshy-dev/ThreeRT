// A thing held by a bone, live: a dark box is a child of the model's joint "tip" as an object
// (`model.getObjectByName("tip")`), 0.75 m up the joint's own axis. A mixer turns the tip 45 degrees (the clip "bend"
// at its end, weight 0.5): the box is where the turned joint holds it, and where it was with the joint as the file
// has it there is sky. The ratio: 1 nit over the box's radiance (a Lambert surface of albedo 0.1 under the sky). A box
// that did not follow the joint: the reverse (0.1).
import { AnimationMixer, BoxGeometry, GLTFModel, Mesh } from "@threert/scene";
import { defineGame } from "@threert/gameplay";
import { animationView, HELD, lambert, MORPH_BLEND, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "animation/bone-attachment-live", features: ["skinning", "animation", "movable"], reference: "converged", temporal: true,
  metric: { kind: "ratio", a: HELD.rest, b: HELD.turned, expected: 10, tolerance: 2.5 },
  live: 30,
  note: "the box's radiance under a 1-nit sky: its albedo, 0.1 nit",
};

let mixer: AnimationMixer | null = null;

export default defineGame<Record<string, never>>({
  state: {},
  setup: () => {
    const scene = sceneWithSky(1);
    const model = new GLTFModel(MORPH_BLEND);
    model.id = "model";
    model.movable = true;
    const box = new Mesh(new BoxGeometry(0.24, 0.24, 0.24), lambert(0.1, "held"));
    box.position.set(0, 0.75, 0);
    box.movable = true;
    model.getObjectByName("tip")!.add(box);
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
