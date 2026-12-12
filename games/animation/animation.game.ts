// Animation: three mannequins (Quaternius Universal Animation Library, CC0) driven by three.js mixers, each showing
// one way a model is posed (docs/RUNTIME.md "Animation").
//
//  - "blender" (left) goes idle, walk, jog, dance in turn, cross-fading from one clip to the next over half a second
//    with the clips' speeds warped into each other. Its clips are the file's own: the engine samples and blends them,
//    the mixer only says how much of each.
//  - "holder" (middle) stands with a torch in its right hand and looks about. The torch is a mesh of the game's,
//    parented to the hand bone as an object; the head is turned by the game over the clip, every frame.
//  - "layered" (right) walks, and now and then flinches: an additive clip the game makes of one of the file's
//    (`AnimationUtils.makeClipAdditive`), layered over the walk. A clip the game made is the mixer's to sample, in
//    the script: three.js's own code, and from then on for every clip of that model.
//
// Click a mannequin to stop or start its mixer. Assets: node tools/fetch-quaternius.ts.
import {
  AdditiveAnimationBlendMode, AnimationMixer, AnimationUtils, BoxGeometry, Color, DirectionalLight, GLTFModel, LoopOnce, Mesh, MeshStandardMaterial,
  PerspectiveCamera, PlaneGeometry, Scene, SkyAtmosphere, type AnimationAction,
} from "@threert/scene";
import { defineGame, type FrameContext } from "@threert/gameplay";

const MANNEQUIN = "assets/quaternius/ual/UAL1_Standard.glb";
const CYCLE = ["Idle_Loop", "Walk_Loop", "Jog_Fwd_Loop", "Dance_Loop"];
/** Seconds a clip of the cycle is held, of which the last `FADE` cross-fade into the next; seconds between flinches. */
const HOLD = 2.5, FADE = 0.5, FLINCH = 3;

type State = { stopped: Record<string, boolean> };

/** What the frame script keeps between frames: the mixers, and where each is in its own show. */
let show: {
  blender: { mixer: AnimationMixer; actions: AnimationAction[]; current: number };
  holder: { mixer: AnimationMixer };
  layered: { mixer: AnimationMixer; flinch: AnimationAction; next: number };
} | null = null;

function start(f: FrameContext<State>) {
  // (Started again, at a seek: the mixers before are stopped, which puts back what they animated.)
  for (const old of show ? [show.blender.mixer, show.holder.mixer, show.layered.mixer] : []) old.stopAllAction();
  const model = (id: string) => f.object(id) as GLTFModel;
  const blender = new AnimationMixer(model("blender"));
  const actions = CYCLE.map((clip) => blender.clipAction(clip)!);
  actions[0]!.play();
  const holder = new AnimationMixer(model("holder"));
  holder.clipAction("Idle_Torch_Loop")!.play();
  const layered = new AnimationMixer(model("layered"));
  layered.clipAction("Walk_Loop")!.play();
  // The flinch, as what it adds to a pose: the file's clip less its own first frame.
  const hit = AnimationUtils.makeClipAdditive(model("layered").animations.find((c) => c.name === "Hit_Chest")!.clone());
  const flinch = layered.clipAction(hit, undefined, AdditiveAnimationBlendMode)!;
  flinch.setLoop(LoopOnce, 1);
  show = { blender: { mixer: blender, actions, current: 0 }, holder: { mixer: holder }, layered: { mixer: layered, flinch, next: 1 } };
}

function frame(f: FrameContext<State>) {
  if (!show || f.snap) start(f);
  const s = show!, dt = f.snap ? 0 : f.dt;
  const running = (id: string) => !f.state.stopped[id];

  // The cycle: by the clock, each clip cross-faded into the next (their speeds warped to meet).
  const b = s.blender, want = Math.floor(f.time / HOLD) % CYCLE.length;
  if (want !== b.current) {
    const from = b.actions[b.current]!, to = b.actions[want]!;
    to.reset().play();
    from.crossFadeTo(to, FADE, true);
    b.current = want;
  }
  if (running("blender")) b.mixer.update(dt);

  // The holder: the clip, then the head turned by the game over it.
  if (running("holder")) s.holder.mixer.update(dt);
  (f.object("holder") as GLTFModel).getObjectByName("Head")!.rotateY(0.6 * Math.sin(f.time * 1.5));

  // The walker flinches every few seconds.
  const l = s.layered;
  if (f.time >= l.next) {
    l.flinch.reset().play();
    l.next = f.time + FLINCH;
  }
  if (running("layered")) l.mixer.update(dt);
}

export default defineGame<State>({
  state: { stopped: {} },
  setup: () => {
    const scene = new Scene();
    const sun = new DirectionalLight(0xffffff, 80000);
    sun.setSunAngles(38, -35);
    scene.add(sun);
    scene.environment = new SkyAtmosphere({ sun });
    const ground = new Mesh(new PlaneGeometry(2000, 2000), new MeshStandardMaterial({ name: "ground", color: [0.35, 0.35, 0.35], roughness: 0.6 }));
    ground.name = "ground";
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
    for (const [id, x, yaw] of [["blender", -1.3, 0.35], ["holder", 0, 0], ["layered", 1.3, -0.35]] as const) {
      const m = new GLTFModel(MANNEQUIN);
      m.id = id;
      m.movable = true;
      m.position.set(x, 0, 0);
      m.rotation.y = yaw;
      scene.add(m);
    }
    // The torch: a glowing box in the holder's right hand, a child of the hand bone's object.
    const torch = new Mesh(new BoxGeometry(0.05, 0.28, 0.05), new MeshStandardMaterial({ name: "torch", color: [0.9, 0.5, 0.2], emissive: new Color(1, 0.55, 0.2), emissiveIntensity: 20000 }));
    torch.name = "torch";
    torch.movable = true;
    torch.position.set(0, 0.1, 0);
    (scene.getObjectByProperty("id", "holder") as GLTFModel).getObjectByName("hand_r")!.add(torch);
    show = null;
    const camera = new PerspectiveCamera(38, 16 / 9, 0.05, 500);
    camera.position.set(0.2, 1.4, 5.2);
    camera.lookAt(0, 0.9, 0);
    camera.setManualExposure(14.6);
    scene.add(camera);
    return { scene, camera, options: { name: "animation", width: 1280, height: 720 } };
  },
  frame,
  handlers: {
    click(tx, ev: { target: string }) {
      const id = tx.decide(["blender", "holder", "layered"].find((x) => x === ev.target), `${ev.target}: not a mannequin`);
      tx.state.stopped[id] = !tx.state.stopped[id];
    },
  },
});
