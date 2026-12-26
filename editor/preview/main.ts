// Draws one GLB file on a plain ground and saves a picture: `threert edit preview`, and the before-and-after pictures.
import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { covering } from "../asset/model.ts";
import { PAINT, PICTURE, fadeIn, pictureGain } from "../game/fade.ts";
import { Link } from "../game/link.ts";

type Vec = [number, number, number];
interface Show { act: string; id: number; file?: string; up?: Vec; out?: string; frame?: [number, number, number, number]; turn?: number; lift?: number; around?: string[]; dot?: Vec }
const sys = (globalThis as any).__native.sys;
const link = new Link(), waiting: Show[] = [];
link.onMessage = m => { if (m.t === "do") waiting.push(m as unknown as Show); };
// Without the system's upscaler: it ended the host twice after 30 to 65 seconds of pictures.
const renderer = new THREE.WebGPURenderer({ antialias: true, hybrid: { upscaler: "off" } } as ConstructorParameters<typeof THREE.WebGPURenderer>[0]);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
await renderer.init();

const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(32, innerWidth / innerHeight, 0.05, 200);
scene.background = new THREE.Color("#c9d3da");
scene.add(new THREE.HemisphereLight("#e6f0ff", "#8a8273", 1.6));
const sun = new THREE.DirectionalLight("#fff2dc", 3);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
scene.add(sun, sun.target);
const ground = new THREE.Mesh(new THREE.CircleGeometry(1, 64).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: "#a5a99f", roughness: 1 }));
ground.receiveShadow = true;
scene.add(ground);

let shown: THREE.Object3D | undefined, busy: { ask: Show; left: number; frame?: number[] } | undefined;

/** Has new paint take the place of a picture's hues, as it does in the game. */
function repaint(mesh: THREE.Mesh) {
  const { geometry: g } = mesh, base = mesh.material as THREE.MeshStandardMaterial, saved = g.getAttribute("_paint"), uv = g.getAttribute(base.map?.channel ? `uv${base.map.channel}` : "uv"), color = g.getAttribute("color");
  if (!saved || !uv || !base.map) return;
  const list = (a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, size: number) => Float32Array.from({ length: a.count * size }, (_, i) => a.getComponent(i / size | 0, i % size));
  const paint = list(saved, 3), { gain } = pictureGain(base.map, list(uv, 2), covering(paint, color && list(color, 4))), look = new THREE.MeshStandardNodeMaterial();
  for (const name in base) if (!/^(id|uuid|type|version)$/.test(name)) (look as any)[name] = (base as any)[name];
  g.setAttribute(PAINT, new THREE.BufferAttribute(Float32Array.from({ length: saved.count * 4 }, (_, i) => i % 4 === 3 ? gain : paint[(i >> 2) * 3 + i % 4]), 4));
  fadeIn(look, base, PICTURE);
  mesh.material = look;
}

async function load(file: string, up?: Vec) {
  const path = `/preview/${file}.glb`, holder = new THREE.Group();
  sys.files[path] = [file, "model/gltf-binary"];
  const { scene: model } = await new GLTFLoader().loadAsync(path);
  if (up) model.quaternion.setFromUnitVectors(new THREE.Vector3(...up).normalize(), new THREE.Vector3(0, 1, 0));
  model.traverse(o => { o.castShadow = o.receiveShadow = true; if ((o as THREE.Mesh).isMesh) repaint(o as THREE.Mesh); });
  holder.add(model);
  return { holder, model, box: new THREE.Box3().setFromObject(holder, true) };
}

async function show(ask: Show) {
  const { holder, model, box } = await load(ask.file!, ask.up);
  if (shown) scene.remove(shown);
  shown = holder;
  // The first of them is the object as it stood, so its ground is the ground of all: one that floats or sinks shows it.
  const others = [];
  for (const file of ask.around ?? []) others.push((await load(file, ask.up)).box);
  const all = box.clone(), floor = (others[0] ?? box).min.y;
  for (const other of others) all.union(other);
  const size = all.getSize(new THREE.Vector3()), middle = all.getCenter(new THREE.Vector3());
  // Two pictures of one object are only comparable from the same place, so a second one can ask for the first one's view.
  const [x, y, z, r] = ask.frame ?? [middle.x, middle.y, middle.z, size.length() / 2];
  ground.position.set(x, floor, z);
  ground.scale.setScalar(r * 6);
  const turn = (ask.turn ?? 30) * Math.PI / 180, far = r / Math.sin(16 * Math.PI / 180) * 1.05;
  camera.position.set(x + Math.sin(turn) * far * 0.9, y + far * (ask.lift ?? 0.42), z + Math.cos(turn) * far * 0.9);
  camera.lookAt(x, y, z);
  sun.position.set(x - r * 3, y + r * 5, z + r * 3);
  sun.target.position.set(x, y, z);
  for (const side of ["left", "bottom"] as const) sun.shadow.camera[side] = -r * 2;
  for (const side of ["right", "top"] as const) sun.shadow.camera[side] = r * 2;
  sun.shadow.camera.far = r * 14;
  sun.shadow.camera.updateProjectionMatrix();
  if (ask.dot) {
    const dot = new THREE.Mesh(new THREE.SphereGeometry(r * 0.035, 16, 12), new THREE.MeshBasicMaterial({ color: "#00e5ff" }));
    dot.position.set(...ask.dot);
    model.add(dot);
  }
  scene.add(holder);
  return [x, y, z, r];
}

link.send({ t: "ready", at: Date.now() });
let loading = false;
renderer.setAnimationLoop(() => {
  link.poll();
  if (busy && !loading) {
    const stats = (renderer as any).getHybridStats?.();
    // Let noise settle and shaders finish before the picture is taken. Other reasons for drawing without rays stay.
    if (!(stats && (stats.rasterReason === "pipeline-compiling" || stats.pendingPrograms || stats.pendingMeshes)) && --busy.left === 1) sys.shot(busy.ask.out);
    if (busy.left <= -1) { link.send({ t: "did", id: busy.ask.id, result: { frame: busy.frame } }); busy = undefined; }
  }
  if (!busy && waiting.length) {
    const ask = waiting.shift()!;
    if (ask.act === "exit") { sys.exit(0); return; }
    busy = { ask, left: 24 };
    loading = true;
    show(ask).then(frame => { busy!.frame = frame; }, e => { link.send({ t: "did", id: ask.id, error: String(e) }); busy = undefined; }).finally(() => { loading = false; });
  }
  renderer.render(scene, camera);
});
