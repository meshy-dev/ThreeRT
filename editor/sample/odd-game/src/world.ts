// A small still life for the checks. Everything in it is made in a way that is hard on a live editor: a file parsed from
// bytes, a painted shape built in code, a material shared for hit flashes, a physics world thrown away between levels.
// It borrows the rock yard's files.
import * as THREE from "three/webgpu";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import RAPIER from "@dimforge/rapier3d-compat";

export const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);
await renderer.init();
await RAPIER.init();

export const scene = new THREE.Scene();
scene.background = new THREE.Color("#101418");
export const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 0.1, 50);
camera.position.set(0, 1.6, 7);
camera.lookAt(0, 1.6, 0);
scene.add(new THREE.HemisphereLight("#ffffff", "#888888", 2.5));

const loader = new GLTFLoader(), rock = (await loader.loadAsync("assets/rock.glb")).scene;
rock.name = "low rock";
rock.position.set(-1.6, 0.2, 0);
// A file that the game keeps inside its own code or save data has no address.
const crate = (await loader.parseAsync(await (await fetch("assets/crate.glb")).arrayBuffer(), "")).scene;
crate.name = "high crate";
crate.position.set(1.6, 2.2, 0);
// Its colours sit on its corners, and the material shows them.
const shape = new THREE.IcosahedronGeometry(0.5, 3), colors = new Float32Array(shape.attributes.position.count * 3);
for (let i = 0; i < colors.length; i += 3) colors.set(shape.attributes.position.getY(i / 3) > 0 ? [0.9, 0.1, 0.1] : [0.9, 0.8, 0.1], i);
shape.setAttribute("color", new THREE.BufferAttribute(colors, 3));
const gem = new THREE.Mesh(shape, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }));
gem.name = "gem";
gem.position.set(1.6, 0.6, 0);
scene.add(rock, crate, gem);

const mesh = (o: THREE.Object3D) => o.getObjectByProperty("isMesh", true) as THREE.Mesh, stone = mesh(rock);
let world: RAPIER.World | undefined, collider: RAPIER.Collider;
/** The level starts again: a new world, and the old one is gone for good. */
function level() {
  world?.free();
  world = new RAPIER.World({ x: 0, y: -9.8, z: 0 });
  const { position } = stone.geometry.attributes;
  collider = world.createCollider(RAPIER.ColliderDesc.trimesh(Float32Array.from(position.array), Uint32Array.from(stone.geometry.index!.array)).setTranslation(-1.6, 0.2, 0));
}
level();

/** One white material for everything that is hit, as many games have it. */
const flash = new THREE.MeshStandardMaterial({ color: "#ffffff", emissive: "#ffffff" }), skin = stone.material;
(globalThis as unknown as { game: unknown }).game = {
  level, state: () => ({}),
  flash(on: boolean) { stone.material = on ? flash : skin; },
  /** How high the collider reaches above the rock's own foot, a little beside its top corner: Rapier 0.21 can miss a ray
   *  that lands on a corner exactly. */
  reach() {
    world!.step();
    const hit = world!.castRay(new RAPIER.Ray({ x: -1.59, y: 20, z: 0.007 }, { x: 0, y: -1, z: 0 }), 40, true);
    return hit && hit.collider.handle === collider.handle ? 20 - hit.timeOfImpact - 0.2 : null;
  },
};
