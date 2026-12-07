// cube: one rotating box. The floor for package size and startup.
import "../shared/start.ts";
import * as THREE from "three/webgpu";
import { FrameProbe } from "../shared/bench.ts";

const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0d1117);

const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 100);
function frameCamera(): void {
  camera.aspect = innerWidth / innerHeight;
  camera.position.set(0, 0, 5 * Math.max(1, 0.8 / camera.aspect)); // back off in portrait
  camera.updateProjectionMatrix();
}
frameCamera();

const cube = new THREE.Mesh(
  new THREE.BoxGeometry(1.4, 1.4, 1.4),
  new THREE.MeshStandardMaterial({ color: 0x4f8cff, roughness: 0.35, metalness: 0.1 }),
);
scene.add(cube);

scene.add(new THREE.HemisphereLight(0xdde8ff, 0x202530, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.5);
sun.position.set(3, 4, 5);
scene.add(sun);

// Drag to spin the cube; it keeps turning on its own.
let dragX: number | null = null;
let spin = 0;
renderer.domElement.addEventListener("pointerdown", (e) => {
  dragX = e.clientX;
  renderer.domElement.setPointerCapture(e.pointerId);
});
renderer.domElement.addEventListener("pointermove", (e) => {
  if (dragX === null) return;
  spin += (e.clientX - dragX) * 0.01;
  dragX = e.clientX;
});
renderer.domElement.addEventListener("pointerup", () => (dragX = null));
renderer.domElement.addEventListener("pointercancel", () => (dragX = null));

addEventListener("resize", () => {
  frameCamera();
  renderer.setSize(innerWidth, innerHeight);
});

const probe = new FrameProbe(renderer);
renderer.setAnimationLoop((time: number) => {
  probe.begin(time);
  const t = time / 1000;
  cube.rotation.set(t * 0.7, t + spin, 0);
  renderer.render(scene, camera);
  probe.end(true);
});
