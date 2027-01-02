// Drag to look around, wheel to come closer, the arrow keys move the sun, A and D turn the bear, Space switches the network.
import * as THREE from "three/webgpu";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { enableNeuralShading, NEURAL_LIMITS } from "@threert/three/neural";
import { stillLife } from "./scene.ts";

const file = async (url: URL) => (await fetch(url)).arrayBuffer();
const [glb, hair, model] = await Promise.all([
  file(new URL("./assets/still-life.glb", import.meta.url)), file(new URL("./assets/fur.bin", import.meta.url)), file(new URL("./assets/still-life.neural", import.meta.url)),
]);
const renderer = new THREE.WebGPURenderer({ antialias: true, requiredLimits: NEURAL_LIMITS });
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.3;
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
await renderer.init();

const life = await stillLife(glb, hair), camera = new THREE.PerspectiveCamera(31, 16 / 9, 0.05, 12);
camera.position.set(0.12, 0.34, 1.18);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.21, 0);
// As far as the network has seen the scene.
Object.assign(controls, { enableDamping: true, enablePan: false, minDistance: 0.45, maxDistance: 1.35, minAzimuthAngle: -0.6, maxAzimuthAngle: 0.6, minPolarAngle: Math.PI / 2 - 0.38, maxPolarAngle: Math.PI / 2 - 0.01 });

const shading = enableNeuralShading(renderer, { model, conditions: life.conditions });
shading.ready.then(there => { if (!there) console.warn("drawn by three.js alone:", shading.stats.reason); });

const held = new Set<string>(), sun = { azimuth: 0.24, height: 0.43 };
addEventListener("keydown", e => { if (e.code === "Space" && !e.repeat) shading.enabled = !shading.enabled; held.add(e.code); });
addEventListener("keyup", e => held.delete(e.code));
const resize = () => {
  // The network's picture is 16:9, whatever the window is.
  const width = Math.min(innerWidth, innerHeight * 16 / 9);
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(width, width * 9 / 16);
};
addEventListener("resize", resize);
resize();

const key = (more: string, less: string) => Number(held.has(more)) - Number(held.has(less));
let last = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  sun.azimuth = THREE.MathUtils.clamp(sun.azimuth + key("ArrowRight", "ArrowLeft") * dt * 0.4, -0.6, 0.48);
  sun.height = THREE.MathUtils.clamp(sun.height + key("ArrowUp", "ArrowDown") * dt * 0.3, 0.17, 0.7);
  life.bear.rotation.y = THREE.MathUtils.clamp(life.bear.rotation.y + key("KeyD", "KeyA") * dt * 0.8, -0.68, 0.68);
  life.setSun(sun.azimuth, sun.height);
  controls.update();
  renderer.render(life.scene, camera);
});
