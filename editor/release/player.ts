// Puts a project's saved edits on the running game, in a build without the editor. The builder puts it in front of the
// game's own entry (editor/release/edits.ts).
//
// The edits go on at the same moment, onto the same copies and by the same code as in the live tool, so a build shows
// what the live game shows after a restart. The GLB files stay as they are: a game that measures its models while it sets
// them up has to find the ones it was written for.
import * as THREE from "three/webgpu";
import { addParts } from "../asset/parts.ts";
import type { Step } from "../asset/plan.ts";
import { frames, throughRender } from "../game/frames.ts";
import { fromBase64 } from "../game/made.ts";
import { isGL } from "../game/older.ts";
import { Colliders } from "../game/physics.ts";
import { Placer } from "../game/place.ts";
import { Swapper } from "../game/swap.ts";
import { Tracker, fileIn, inScene, type Asset, type Copy, type Site } from "../game/track.ts";

/** `made`: the source file of a mesh that the game builds in code, as base64. */
export interface SavedEdit { key: string; steps: Step[]; made?: string }

/** `parts`: the files that steps take parts from, as base64. `physics`: the physics libraries the game uses. `site`: where the game's files are, if not as in its project. */
export function start({ assets, parts = {}, physics = [], site }: { assets: SavedEdit[]; parts?: Record<string, string>; physics?: unknown[]; site?: Site }) {
  for (const [name, data] of Object.entries(parts)) addParts(name, fromBase64(data));
  const tracker = new Tracker(), swapper = new Swapper(tracker), colliders = new Colliders(g => tracker.original(g)), placer = new Placer(tracker, colliders), saved = new Map(assets.map(a => [a.key, a.steps]));
  tracker.only = saved;
  if (site) tracker.pathOf = fileIn(site);
  for (const { key, made } of assets) if (made) tracker.wanted.set(key, fromBase64(made));
  tracker.install(Tracker.listen());
  tracker.onLoaded = m => swapper.prepare(m);
  swapper.saved = key => saved.get(key);
  // Also a copy that the game makes around the edited shape of another.
  tracker.onCopy = c => { if (saved.has(c.asset.key) || [...c.meshes.values()].some(r => { const g = r.deref()?.geometry; return g && tracker.original(g) !== g; })) swapper.waiting.add(c); };
  for (const m of physics) colliders.watch(m);

  swapper.onShape = list => {
    const before = new Map<THREE.Mesh, THREE.BufferGeometry>(), copies = new Map<Asset, Set<Copy>>();
    for (const { mesh, before: was } of list) {
      if (!before.has(mesh)) before.set(mesh, was);
      const copy = tracker.tag(mesh)?.copy;
      if (copy) copies.set(copy.asset, (copies.get(copy.asset) ?? new Set()).add(copy));
    }
    for (const [asset, some] of copies) try { colliders.follow([...some], before, asset.copies); } catch (e) { tell(`The collision shape of ${asset.name} stays as it was: ${(e as Error).message ?? e}`); }
  };
  const show = (asset: Asset, drawing = false) => {
    const steps = saved.get(asset.key);
    if (steps) try { tracker.silently(() => { swapper.prepareChange(asset, steps).show(drawing); placer.show(asset, steps, swapper.waiting); }); } catch (e) { tell(`The saved edit of ${asset.name} does not show: ${(e as Error).message ?? e}`); }
  };

  const dress = (scene: THREE.Scene) => aside(() => {
    swapper.undress();
    tracker.settle(scene);
    const assets = swapper.disturbed();
    for (const c of swapper.waiting) if (inScene(c, scene)) { swapper.waiting.delete(c); assets.add(c.asset); }
    for (const asset of assets) show(asset, true);
    placer.keep();
    swapper.wear();
  }), undress = () => swapper.undress();
  // A page has the renderers of three/webgpu, or WebGLRenderer, whose render() is made anew for every one of them.
  for (const target of [THREE.WebGPURenderer?.prototype, THREE.RenderPipeline?.prototype]) if (target) onRender(target, dress, undress);
  globalThis.__THREE_DEVTOOLS__!.addEventListener("observe", e => { const { detail } = e as CustomEvent; if (detail && isGL(detail)) onRender(detail, dress, undress); });

  // Asked for before the game asks for its first frame, so every frame starts here.
  const frame = () => {
    requestAnimationFrame(frame);
    aside(() => {
      frames.count++;
      for (const asset of swapper.restless(performance.now())) show(asset);
      colliders.meet(() => swapper.edited());
      if (swapper.untidy) swapper.tidy();
    });
  };
  requestAnimationFrame(frame);
  return { tracker, swapper, colliders };
}

const told = new Set<string>();
/** Says something once, however many frames it is true for. */
function tell(message: string) { if (!told.has(message)) { told.add(message); console.warn(message); } }

/** Does something beside the game. What goes wrong here must not stop it, and three.js draws a random number for the name
 *  of every new object, which a game with a random() of its own that it has given a seed would miss. */
function aside(run: () => void) {
  const { random } = Math;
  Math.random = plain;
  try { run(); } catch (e) { tell(`The saved edits: ${(e as Error).stack ?? e}`); } finally { Math.random = random; }
}
const plain = Math.random;

let depth = 0, inside = false;
/** Has `before` run right before a scene is drawn, and `after` once it is. `target`: something with a render(): a renderer,
 *  the prototype of one, or a chain of post-processing, whose steps draw the scene. */
export function onRender(target: object, before: (scene: THREE.Scene) => void, after: () => void) {
  const on = target as { render(...what: unknown[]): unknown }, { render } = on;
  throughRender(target);
  on.render = function (this: unknown, ...what) {
    const root = what[0] as THREE.Scene | undefined, scene = root?.isScene ? root : undefined;
    // What a scene has drawn while it is drawn itself, such as a mirror, belongs to the same picture.
    if (inside || depth && !scene) return render.apply(this, what);
    inside = !!scene;
    depth++;
    try {
      if (scene) before(scene);
      return render.apply(this, what);
    } finally {
      depth--;
      inside = false;
      after();
    }
  };
}

declare global { var __THREE_DEVTOOLS__: EventTarget | undefined; }
