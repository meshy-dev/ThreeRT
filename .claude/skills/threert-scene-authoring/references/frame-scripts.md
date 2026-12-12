# Gameplay vs frame scripts

A game has two kinds of logic. Put each behaviour on the right side.

| | handlers (`handlers`, `tick`) | frame script (`frame(f)`) |
|---|---|---|
| UE equivalent | server gameplay: replicated state, RPCs | an actor's Tick on a client, MPC / MID animation, Niagara |
| Runs | in the room (or locally in `play`), once per event | on the render node, every rendered frame, and with `dt = 0` after setup / commits |
| Reads / writes | the game state (`tx.state`): committed, logged, replayed | reads committed `f.state`; changes the scene (`f.scene`, `f.camera`, `f.object(id)`) |
| Use for | rules, scores, targets ("the shop is closed", "it is raining") | what the scene shows for that state, and how it gets there: flicker, ramps, staggered switching |
| Randomness / time | `tx.random()`, `tx.now` (deterministic) | `f.random()`, `f.time`, `f.dt`, `f.now`; module variables may hold animation state |

Handlers never touch the scene: the world is the state. The scene is a function of it, computed by `frame` on every
node that renders the room.

Pattern (what a UE "Director" actor does in its Tick; `showcase/daylight-home/daylight-home.game.ts` eases its sun
and camera this way):

- The handler commits a **target** in the state:
  ```ts
  rain(tx) {
    tx.state.rain = tx.state.rain > 0.5 ? 0 : 1;
  }
  ```
- The frame script eases toward it, and shows it settled when `f.snap` (after setup or a replaced state, e.g. a
  render of a room's state):
  ```ts
  // UE's FInterpConstantTo: move toward `to` at `speed` per second, without overshooting.
  const constTo = (x: number, to: number, dt: number, speed: number) => x + Math.sign(to - x) * Math.min(Math.abs(to - x), speed * dt);
  frame(f) {
    cur = f.snap ? f.state.rain : constTo(cur, f.state.rain, f.dt, 0.6);
    f.scene.rain = cur;
  }
  ```
- Objects the state creates or removes (balls, coins): reconcile in `frame` (add what the state has and the scene
  lacks, remove the rest), keyed by ids stored in the state.
- For events with a duration (a power cut), store `tx.now` in the state. The frame script compares it with `f.now`.

Cost on the renderer (objects report their own changes, so untouched objects cost nothing):

- **Cheap, every frame is fine:** `power`, light `intensity` / `color`, material `emissiveIntensity` / `color` /
  `roughness` / …, material-function parameters (`material.shader.params`, `needsUpdate`), `scene.wetness` / `rain`,
  fog density / extinction, the camera. These rewrite GPU table entries in place.
- **Expensive, avoid per frame on big scenes:** `position` / `quaternion` / `scale` / `visible`, adding or removing
  objects. These rebuild the GPU scene (about 0.7 s for a 4 M-triangle street; milliseconds for small rooms).

Run and measure:

```bash
node tools/bundle-game.ts games/x/x.game.ts                                    # -> out/bundles/x.js
renderer/target/release/threert-render play out/bundles/x.js                   # window; the game's `keys` work
renderer/target/release/threert-render live out/bundles/x.js --scale 0.6       # headless; stdin:
#   {"cmd":"event","type":"rain"}  {"cmd":"click","u":0.5,"v":0.4}  {"cmd":"snapshot","path":"x.png"}
#   stderr reports the frame-script cost (script + commit) every 2 s; keep it under ~1 ms
renderer/target/release/threert-render edit-check out/bundles/x.js --events '[{"type":"rain"}]'   # in place == rebuilt
```

## Characters: a mixer in the frame script

A character is a `GLTFModel` and a three.js `AnimationMixer` on it (docs/RUNTIME.md "Animation"). The state says what
it does ("walking", "sitting"); the frame script keeps the mixer in a module variable, cross-fades to the clip of the
state when the state changed, and steps the mixer by `f.dt` (`games/animation/animation.game.ts`).

```ts
let mixer: AnimationMixer | null = null, playing = "";
function frame(f: FrameContext<State>) {
  const model = f.object("guard") as GLTFModel;
  if (!mixer || f.snap) { mixer = new AnimationMixer(model); playing = ""; }
  const clip = f.state.guard === "walking" ? "Walk_Loop" : "Idle_Loop";
  if (clip !== playing) {
    const to = mixer.clipAction(clip)!.reset().play();
    if (playing) mixer.clipAction(playing)!.crossFadeTo(to, f.snap ? 0 : 0.3, true);
    playing = clip;
  }
  mixer.update(f.dt);
}
```

- Clips of the file as they are (`model.animations`, or by name) are sampled by the engine: a crowd of mixers is cheap.
  A clip made in the script (tracks on the model's nodes, `AnimationUtils.subclip`, `makeClipAdditive`) is sampled in
  the script for that model: for a hero, not for a crowd.
- A prop in a hand: `model.getObjectByName("hand_r")!.add(prop)` (the prop `movable`). A look-at: turn the bone's
  object after `mixer.update`, every frame; it is the clip's again at the next update.
- A face: the mesh node's `morphTargetInfluences[morphTargetDictionary.smile]`.
- A pose without a mixer is still `model.animation = { clip, time }`; the two add up (the mixer over it).
