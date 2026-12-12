// A mixer on a GLTFModel (src/model.ts): what reaches the engine of its work, and the model's nodes as objects. The
// engine here is a stand-in that knows one small file (two joints, a mesh node with a morph target, two clips) and
// poses it by a rule simple enough to check by eye; tools/check-animation.ts holds the real engine to three.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as RT from "../src/index.ts";

const INFO: RT.ModelInfo = {
  nodes: [
    { name: "root", children: [1, 2], t: [0, 0, 0], r: [0, 0, 0, 1], s: [1, 1, 1], joint: true, mesh: false, skinned: false },
    { name: "hand", children: [], t: [0, 1, 0], r: [0, 0, 0, 1], s: [1, 1, 1], joint: true, mesh: false, skinned: false },
    { name: "face", children: [], t: [0, 2, 0], r: [0, 0, 0, 1], s: [1, 1, 1], joint: false, mesh: true, skinned: true, targets: ["smile"], weights: [0.25] },
  ],
  roots: [0],
  // "walk" moves the hand (its translation); "wave" turns it and moves the root.
  clips: [{ name: "walk", duration: 1, channels: [1, 0] }, { name: "wave", duration: 2, channels: [1, 1, 0, 0] }],
};
const REST = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 2, 0, 0, 0, 0, 1, 1, 1, 1, 0.25];

let asked = { info: 0, clip: 0, pose: 0 };
function install() {
  asked = { info: 0, clip: 0, pose: 0 };
  (globalThis as { __engine?: unknown }).__engine = {
    modelInfo: (uri: string) => {
      asked.info++;
      if (uri !== "guard.glb") throw new Error(`no ${uri}`);
      return JSON.stringify(INFO);
    },
    modelClip: (_uri: string, clip: string) => {
      asked.clip++;
      return JSON.stringify(clip === "#0"
        ? { name: "walk", duration: 1, tracks: [{ node: 1, path: "translation", interpolation: "LINEAR", times: [0, 1], values: [0, 1, 0, 4, 1, 0] }] }
        : { name: "wave", duration: 2, tracks: [{ node: 1, path: "rotation", interpolation: "STEP", times: [0, 1], values: [0, 0, 0, 1, 0, 0, 1, 0] }, { node: 0, path: "translation", interpolation: "LINEAR", times: [0, 2], values: [0, 0, 0, 0, 0, 2] }] });
    },
    // The stand-in's pose: the last "walk" layer puts the hand at x = 4 x its time; the nodes and weights named, over it.
    modelPose: (_uri: string, d: RT.AnimationDesc | null) => {
      asked.pose++;
      const out = Float32Array.from(REST);
      for (const l of d?.layers ?? []) if (l.clip === "#0" && l.weight > 0) out[10] = 4 * l.time;
      return out;
    },
  };
}

function bound() {
  install();
  const scene = new RT.Scene();
  const model = new RT.GLTFModel("guard.glb");
  model.name = "guard";
  scene.add(model);
  const camera = new RT.PerspectiveCamera();
  scene.add(camera);
  const engine = new RT.RecordingEngine();
  const binding = new RT.SceneBinding(engine, scene, camera);
  binding.sync();
  engine.take();
  /** The poses sent since the last asking. */
  const poses = () => {
    binding.sync();
    return engine.take().filter((c) => c[0] === "animation").map((c) => c[2] as RT.AnimationDesc | null);
  };
  return { scene, model, engine, binding, poses };
}

test("a model's clips are the file's, and a mixer's actions on them reach the engine as layers", () => {
  const { model, poses } = bound();
  assert.equal(asked.info, 0, "a model nobody asks about asks the engine nothing");
  assert.deepEqual(model.animations.map((c) => [c.name, c.duration]), [["walk", 1], ["wave", 2]]);
  assert.ok(model.animations[0] instanceof RT.AnimationClip);
  assert.equal(new RT.GLTFModel("guard.glb").animations[0], model.animations[0], "the clips are the file's: one object for all its models");
  assert.equal(asked.info, 1);

  const mixer = new RT.AnimationMixer(model);
  const walk = mixer.clipAction("walk")!, wave = mixer.clipAction(model.animations[1]!)!;
  walk.play();
  assert.deepEqual(poses(), [], "an action played is nothing yet (three.js: at the next update)");
  mixer.update(0.25);
  assert.deepEqual(poses(), [{ clip: "", time: 0, loop: true, layers: [{ clip: "#0", time: 0.25, weight: 1, group: 1 }] }]);
  mixer.update(0);
  assert.deepEqual(poses(), [], "the same layers: not sent again");
  // A cross-fade: both, by their weights, in the mixer's order; the one faded out stays, at none.
  wave.play();
  walk.crossFadeTo(wave, 1, false);
  mixer.update(0.25);
  assert.deepEqual(poses()[0]!.layers, [{ clip: "#0", time: 0.5, weight: 0.75, group: 1 }, { clip: "#1", time: 0.25, weight: 0.25, group: 1 }]);
  mixer.update(1);
  assert.deepEqual(poses()[0]!.layers!.map((l) => [l.clip, l.weight]), [["#0", 0], ["#1", 1]]);
  // Stopped while the other plays: what only it animated goes back at once, the rest holds until the update.
  walk.stop();
  assert.deepEqual(poses()[0]!.layers![0], { clip: "#0", time: 0.5, weight: 0, within: ["#1"], group: 1 });
  mixer.update(0.1);
  assert.deepEqual(poses()[0]!.layers!.map((l) => l.clip), ["#1"]);
  wave.stop();
  assert.deepEqual(poses(), [null], "nothing plays: the file's pose");
  assert.equal(asked.clip, 0, "the clips' keys never crossed");
});

test("a mixer made anew in place of another: the one left behind is let go", () => {
  const { model, poses } = bound();
  const first = new RT.AnimationMixer(model);
  first.clipAction("walk")!.play();
  first.update(0.5);
  poses();
  const second = new RT.AnimationMixer(model);
  second.clipAction("walk")!.play();
  second.update(0.125);
  assert.deepEqual(poses()[0]!.layers, [{ clip: "#0", time: 0.125, weight: 1, group: 1 }]);
  // Two that animate different things both stay, the last to update last.
  const waving = new RT.AnimationMixer(model);
  waving.clipAction("wave")!.play();
  waving.update(0.5);
  assert.deepEqual(poses()[0]!.layers!.map((l) => [l.clip, l.group]), [["#0", 1], ["#1", 2]]);
  second.update(0.125);
  assert.deepEqual(poses()[0]!.layers!.map((l) => [l.clip, l.group]), [["#1", 1], ["#0", 2]]);
});

test("a model's nodes as objects: where the pose puts them, and what scene code changes of them", () => {
  const { scene, model, poses } = bound();
  assert.equal(scene.getObjectByName("hand"), undefined, "a search from above asks no model for its file");
  assert.equal(asked.info, 0);
  assert.equal(model.getObjectByName("nose"), undefined);
  assert.equal(model.children.length, 0, "a name the file has not makes no objects");
  const hand = model.getObjectByName("hand")!, root = model.getObjectByName("root")!;
  const face = model.getObjectByName("face") as RT.Object3D & { morphTargetInfluences: number[]; morphTargetDictionary: Record<string, number> };
  assert.ok((hand as RT.Bone).isBone && hand.parent === root && root.parent === model && !(face as { isBone?: boolean }).isBone);
  assert.deepEqual([hand.position.toArray(), face.morphTargetInfluences, face.morphTargetDictionary], [[0, 1, 0], [0.25], { smile: 0 }]);
  assert.equal(scene.getObjectByName("hand"), hand, "once they are objects, a search from above finds them");
  assert.deepEqual(RT.modelNode(hand), { model, index: 1 });
  assert.deepEqual(poses(), [], "the file's pose still: nothing to send");

  const mixer = new RT.AnimationMixer(model);
  mixer.clipAction("walk")!.play();
  mixer.update(0.5);
  assert.equal(hand.position.x, 2, "the object is where the engine's pose puts the node");
  assert.deepEqual(poses()[0], { clip: "", time: 0, loop: true, layers: [{ clip: "#0", time: 0.5, weight: 1, group: 1 }] }, "nothing changed by scene code: layers alone");
  // Scene code turns the root (no clip animates it), moves the hand (a clip does) and sets a weight.
  root.quaternion.set(0, 0, 1, 0);
  hand.position.x = 9;
  face.morphTargetInfluences[face.morphTargetDictionary.smile!] = 1;
  let sent = poses()[0]!;
  assert.deepEqual([sent.nodes, sent.morphs], [{ "#0": [0, 0, 0, 0, 0, 1, 0, 1, 1, 1], "#1": [9, 1, 0, 0, 0, 0, 1, 1, 1, 1] }, { "#2": [1] }]);
  mixer.update(0.25);
  assert.equal(hand.position.x, 3, "at the next update the animated node is the clip's again");
  sent = poses()[0]!;
  assert.deepEqual([Object.keys(sent.nodes!), sent.morphs], [["#0"], { "#2": [1] }], "what no clip animates stays as scene code has it");
  mixer.stopAllAction();
  assert.deepEqual(hand.position.toArray(), [0, 1, 0], "stopped: the node is back as the file has it");

  // A thing parented to a node is an object of the scene, under the node's object; a bare node is none.
  const sword = new RT.Mesh(new RT.BoxGeometry(0.1, 1, 0.1));
  sword.name = "sword";
  hand.add(sword);
  const engine = new RT.RecordingEngine();
  new RT.SceneBinding(engine, scene, scene.children.find((c) => c instanceof RT.PerspectiveCamera) as RT.PerspectiveCamera).sync();
  const objects = engine.take().filter((c) => c[0] === "object").map((c) => c[2] as { name: string; kind: string; parent: number | null });
  const named = (name: string) => objects.find((o) => o.name === name);
  assert.deepEqual([named("guard")?.kind, named("root")?.kind, named("hand")?.kind, named("sword")?.kind, named("face")], ["model", "group", "group", "mesh", undefined], "the model, the nodes that carry the sword, the sword; not the bare face");
});

test("a clip of scene code's on a model's node: the mixer samples every clip of that model itself", () => {
  const { model, poses } = bound();
  const mixer = new RT.AnimationMixer(model);
  const walk = mixer.clipAction("walk")!;
  walk.play();
  mixer.update(0.5);
  assert.deepEqual(poses()[0]!.layers, [{ clip: "#0", time: 0.5, weight: 1, group: 1 }]);
  assert.ok(!model.scripted && model.children.length === 0);
  // A nod the game makes: a track on the model's node "root".
  const nod = new RT.AnimationClip("nod", 1, [new RT.VectorKeyframeTrack("root.scale", [0, 1], [1, 1, 1, 3, 3, 3])]);
  mixer.clipAction(nod)!.play();
  assert.ok(model.scripted, "a track of scene code's binds a node of the model");
  mixer.update(0.25);
  const sent = poses()[0]!;
  assert.equal(sent.layers, undefined, "no layer is the engine's to sample");
  // walk at 0.75 s: the hand at x = 3 (the file's keys, sampled by three.js's code here); nod at 0.25 s: scale 1.5.
  assert.deepEqual(sent.nodes, { "#0": [0, 0, 0, 0, 0, 0, 1, 1.5, 1.5, 1.5], "#1": [3, 1, 0, 0, 0, 0, 1, 1, 1, 1] });
  assert.equal(asked.clip, 1, "the clip in play was asked for, once");
  // The file's clip's tracks, as three.js's loader names them; taking them makes the clip scene code's.
  const other = new RT.GLTFModel("guard.glb"), wave = other.animations[1] as RT.ModelClip;
  assert.ok(new RT.AnimationMixer(other).clipAction(wave)!._host === other, "another model of the file is still the engine's to pose");
  assert.deepEqual(wave.tracks.map((t) => [t.name, t.constructor.name, t.getInterpolation()]), [["hand.quaternion", "QuaternionKeyframeTrack", RT.InterpolateDiscrete], ["root.position", "VectorKeyframeTrack", RT.InterpolateLinear]]);
  assert.ok(wave._opened && !other.hostsAction(new RT.AnimationMixer(other).clipAction(wave)!));
  // A part of a clip is a clip of scene code's (the file's own is untouched).
  const walkClip = other.animations[0] as RT.ModelClip;
  const part = RT.AnimationUtils.subclip(walkClip, "part", 0, 15, 30);
  assert.ok(!(part instanceof RT.ModelClip) && part.tracks.length === 1 && !walkClip._opened);
});
