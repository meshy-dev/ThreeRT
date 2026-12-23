// Draws one GLB file on a plain ground and saves a picture: `threert edit preview`, and the before-and-after pictures.
import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Link } from "../link.ts";

interface Show { act: string; id: number; file?: string; up?: [number, number, number]; out?: string; frame?: [number, number, number, number]; turn?: number }
const sys = (globalThis as any).__native.sys;
const link = new Link(), waiting: Show[] = [];
link.onMessage = m => { if (m.t === "do") waiting.push(m as unknown as Show); };
const renderer = new THREE.WebGPURenderer({ antialias: true });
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

async function show(ask: Show) {
  const path = `/preview/${ask.file}.glb`;
  sys.files[path] = [ask.file, "model/gltf-binary"];
  const gltf = await new GLTFLoader().loadAsync(path);
  if (shown) scene.remove(shown);
  const holder = shown = new THREE.Group();
  holder.add(gltf.scene);
  if (ask.up) gltf.scene.quaternion.setFromUnitVectors(new THREE.Vector3(...ask.up).normalize(), new THREE.Vector3(0, 1, 0));
  gltf.scene.traverse(o => { o.castShadow = o.receiveShadow = true; });
  const box = new THREE.Box3().setFromObject(holder, true), size = box.getSize(new THREE.Vector3()), middle = box.getCenter(new THREE.Vector3());
  // Two pictures of one object are only comparable from the same place, so a second one can ask for the first one's view.
  const [x, y, z, r] = ask.frame ?? [middle.x, middle.y, middle.z, size.length() / 2];
  ground.position.set(x, box.min.y, z);
  ground.scale.setScalar(r * 6);
  const turn = (ask.turn ?? 30) * Math.PI / 180, far = r / Math.sin(16 * Math.PI / 180) * 1.05;
  camera.position.set(x + Math.sin(turn) * far * 0.9, y + far * 0.42, z + Math.cos(turn) * far * 0.9);
  camera.lookAt(x, y, z);
  sun.position.set(x - r * 3, y + r * 5, z + r * 3);
  sun.target.position.set(x, y, z);
  for (const side of ["left", "bottom"] as const) sun.shadow.camera[side] = -r * 2;
  for (const side of ["right", "top"] as const) sun.shadow.camera[side] = r * 2;
  sun.shadow.camera.far = r * 14;
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(holder);
  return [x, y, z, r];
}

link.send({ t: "ready", at: Date.now() });
let loading = false;
renderer.setAnimationLoop(() => {
  link.poll();
  if (busy && !loading) {
    const stats = (renderer as any).getHybridStats?.();
    // Let noise settle and shaders finish before the picture is taken.
    if (!(stats && (stats.rasterReason || stats.pendingPrograms || stats.pendingMeshes)) && --busy.left === 1) sys.shot(busy.ask.out);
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
