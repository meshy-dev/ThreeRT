// A small game for release.test.ts, played in a thread of its own: with the live editor, with what a build has of it,
// or plain. Its renderer only notes what it is given to draw, and its time goes on by hand.
import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import { parseHTML } from "linkedom";
import { bytesOf } from "./samples.ts";

/** `site`: where the page has the models. */
const { mode, module, hello, site } = workerData as { mode: "live" | "build" | "plain"; module: string; hello: unknown; site: string }, globals = globalThis as any;
let now = 1000, queue: ((at: number) => void)[] = [];
const { window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globals, { self: globals, window: globals, document: window.document, Element: window.Element, addEventListener: () => {}, innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, location: { href: "http://game/index.html" },
  requestAnimationFrame: (fn: (at: number) => void) => queue.push(fn), cancelAnimationFrame: () => {} });
performance.now = () => now;
const said: string[] = [];
console.log = () => {};
// Node reads no pictures. These come a moment later, as they do in a browser.
globals.createImageBitmap = (blob: Blob) => new Promise(done => setImmediate(done, { width: 64, height: 64, size: blob.size, close() {} }));
console.warn = (...what) => { said.push(what.join(" ")); };

const load = (name: string): Promise<any> => import(name), THREE = await load("three/webgpu"), { GLTFLoader } = await load("three/addons/loaders/GLTFLoader.js"), rapier = await load("@dimforge/rapier3d-compat");

// ------------------------------------------------------------------------------------------------ the renderer

const log: string[] = [], draws: string[][] = [];
let seen: string[] = [];
const sum = (a: any) => a ? createHash("sha256").update(new Uint8Array(a.array.buffer, a.array.byteOffset, a.array.byteLength)).digest("hex").slice(0, 8) : "-";
const shape = (g: any) => [g.attributes.position, g.attributes.normal, g.attributes.color, g.index].map(sum).join();
/** Where it is drawn: which way its x points, and its place. */
const place = (o: any) => { const m = o.isInstancedMesh ? new THREE.Matrix4() : o.matrixWorld; if (o.isInstancedMesh) o.getMatrixAt(1, m); return [0, 2, 12, 13, 14].map(i => m.elements[i].toFixed(3)).join(); };
const look = (m: any) => [m.color?.getHexString(), m.roughness, m.metalness, m.emissive?.getHexString(), !!m.vertexColors, ...(m.map ? [`picture of ${m.map.image?.size}`] : [])].join();
const proto = Object.getPrototypeOf(THREE.WebGPURenderer.prototype), v4 = () => new THREE.Vector4(0, 0, 800, 600);
Object.assign(proto, {
  render(this: any, root: any, camera: any) {
    seen.push(`draw ${root.name} ${camera.name}`);
    root.updateMatrixWorld();
    root.traverseVisible((o: any) => { if (o.isMesh) { seen.push(`${o.name} ${shape(o.geometry)}@${place(o)} ${look(o.material)}`); o.onBeforeRender(this, root, camera); } });
  },
  getViewport: (v: any) => v.copy(v4()), setViewport() {}, getScissor: (v: any) => v.copy(v4()), setScissor() {}, getScissorTest: () => false, setScissorTest() {}, getSize: (v: any) => v.set(800, 600),
  getRenderTarget: () => null, setRenderTarget() {}, getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0,
});
THREE.RenderPipeline.prototype.render = () => { renderer.render(scene, camera); renderer.render(bag, camera); };
const renderer = Object.defineProperties(Object.create(THREE.WebGPURenderer.prototype), { autoClear: { value: true, writable: true }, toneMapping: { value: 0, writable: true }, domElement: { value: window.document.createElement("canvas") },
  _clearColor: { value: Object.assign(new THREE.Color(0), { a: 1 }), writable: true }, _mrt: { value: null, writable: true } });

// ------------------------------------------------------------------------------------------------ in front of the game

const own = () => [performance, performance.now, Date, setTimeout, setInterval, globals.requestAnimationFrame, Math.random], before = own();
if (mode === "build") await load(module);
if (mode === "live") {
  let sent = false;
  globals.__native = { sys: { log() {}, readAsset: () => sent ? undefined : (sent = true, JSON.stringify(hello)) } };
  const { live } = await load("../game/main.ts");
  live.start({ physics: [await load("@dimforge/rapier3d-compat")] });
}
const untouched = own().every((f, i) => f === before[i]);
await rapier.init();

// ------------------------------------------------------------------------------------------------ the game

let seed = 7;
Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
const file = (name: string): Promise<any> => new Promise((done, fail) => Object.assign(new GLTFLoader(), { liveEditURL: `http://game/${site}${name}.glb` }).parse(bytesOf(name).slice().buffer, "", done, fail));
/** A mushroom that the game has inside its own code. */
function inMemory(): Promise<any> { return new Promise((done, fail) => Object.assign(new GLTFLoader(), { liveEditURL: "blob:http://game/1234", liveEditName: "blob:http://game/1234" }).parse(bytesOf("mushroom").slice().buffer, "", done, fail)); }
let scene = Object.assign(new THREE.Scene(), { name: "world" });
const bag = Object.assign(new THREE.Scene(), { name: "bag" }), camera = Object.assign(new THREE.PerspectiveCamera(), { name: "eye" }), back = Object.assign(new THREE.PerspectiveCamera(), { name: "mirror" });
const [crate, rock, lantern] = [await file("crate"), await file("rock"), await file("lantern")], held = await inMemory(), template = rock.scene, stone = template.getObjectByProperty("isMesh", true);
const world = new rapier.World({ x: 0, y: 0, z: 0 }), colliders: any[] = [];
const sizeOf = (o: any) => new THREE.Box3().setFromObject(o).getSize(new THREE.Vector3());
/** The game knows how large its rocks are, and gives each a box of that size. */
function put(o: any, name: string, x: number, solid = false) {
  o.traverse((m: any) => { if (m.isMesh) m.name = name; });
  o.position.set(x, 0, 0);
  scene.add(o);
  const s = sizeOf(o);
  log.push(`${name} is ${s.toArray().map((v: number) => v.toFixed(4))}`);
  if (solid) colliders.push([name, world.createCollider(rapier.ColliderDesc.cuboid(s.x / 2, s.y / 2, s.z / 2).setTranslation(x, new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()).y, 0))]);
  return o;
}
let rocks: any[] = [];
const level = () => { rocks = [0, 1, 2].map(i => put(template.clone(), "rock " + "abc"[i], i * 5, true)); };
put(crate.scene, "crate", -5); put(crate.scene.clone(), "crate 2", -10); put(lantern.scene, "lantern", -15); put(held.scene, "mushroom", -20);
level();
const post = new THREE.CylinderGeometry(0.1, 0.1, 1, 8), wood = new THREE.MeshStandardMaterial({ color: "#8a6a48" })
const fence = (x: number, g = post) => { const m = new THREE.Mesh(g, wood); m.name = "Post"; m.position.set(x, 0, 8); scene.add(m); };
fence(0); fence(4); fence(8, post.clone());
// Two that the game makes around the shape it has loaded.
put(new THREE.Mesh(stone.geometry, stone.material), "wall", 40);
const pile = new THREE.InstancedMesh(stone.geometry, stone.material, 3);
for (let i = 0; i < 3; i++) pile.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i * 3, 0, 60));
scene.add(Object.assign(pile, { name: "pile" }));
const mirror = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial());
mirror.name = "mirror";
scene.add(mirror);
mirror.onBeforeRender = (r: any, _: any, c: any) => { if (c !== back) r.render(scene, back); };
const pipeline = Object.assign(Object.create(THREE.RenderPipeline.prototype), { renderer });

const grey = new THREE.Color();
const at: Record<number, () => void> = {
  // One more of each while the game runs.
  5: () => { rocks.push(put(template.clone(), "rock late", 25)); fence(12); },
  // The level starts again: the same things in the same places, made anew.
  10: () => { for (const r of rocks) scene.remove(r); },
  12: level,
  // A hit flash, which is over soon.
  16: () => { grey.copy(stone.material.color); stone.material.color.set("#ffffff"); },
  19: () => { stone.material.color.copy(grey); },
  // Moss that stays: what is edited starts from there.
  25: () => { stone.material.color.set("#227733"); wood.color.set("#ffffff"); },
  80: () => { bag.add(template.clone()); },
  // The game breaks one into something else.
  85: () => { rocks[0].getObjectByProperty("isMesh", true).geometry = new THREE.TetrahedronGeometry(1); },
  // It starts the level again in a scene of its own, and leaves the old one as it is.
  90: () => { scene = Object.assign(new THREE.Scene(), { name: "world again" }); level(); },
};
const next = mode === "live" ? globals.__live.requestAnimationFrame : globals.requestAnimationFrame;
let frame = 0;
const loop = () => {
  next(loop);
  at[++frame]?.();
  // This one it puts where it wants it in every frame.
  held.scene.position.set(-20, 0.5 * Math.sin(frame / 5), 0);
  // Later on its pictures come out of post-processing.
  if (frame < 40) renderer.render(scene, camera); else pipeline.render();
  // Between two pictures the game finds what it has put there.
  log.push(`${frame} ${look(rocks[1].getObjectByProperty("isMesh", true).material)} ${look(wood)} ${Math.random()}`);
};
next(loop);
for (let i = 0; i < 95; i++) {
  now += 16;
  seen = [];
  for (const fn of queue.splice(0)) fn(now);
  draws.push(seen);
  await new Promise(r => setImmediate(r));
}
seen = [];
if (mode === "build") {
  // A renderer that makes its own render(), and says that it is there as three.js does.
  const other = { isWebGLRenderer: true, render: proto.render };
  globals.__THREE_DEVTOOLS__.dispatchEvent(new CustomEvent("observe", { detail: other }));
  other.render(scene, camera);
}
parentPort!.postMessage({ draws, webgl: seen, log, said, untouched: untouched && own().slice(0, -1).every((f, i) => f === before[i]), boxes: colliders.map(([name, c]) => [name, ...["x", "y", "z"].map(k => +c.halfExtents()[k].toFixed(4))].join()), stand: Object.fromEntries(colliders.map(([name, c]) => [name, ["x", "y", "z"].map(k => c.translation()[k])])) });
