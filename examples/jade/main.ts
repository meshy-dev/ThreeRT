// Drag to look around, wheel to come closer. The lamp goes to and fro by itself. Space, or a double tap, switches the network.
import * as THREE from "three/webgpu";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { enableNeuralShading, NEURAL_LIMITS } from "@threert/three/neural";
import { tea } from "./scene.ts";

const renderer = new THREE.WebGPURenderer({ antialias: true, requiredLimits: NEURAL_LIMITS });
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.3;
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
await renderer.init();

const { scene, camera, setLamp, conditions } = tea(), controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0.09, 0);
// As far as `view` in scene.ts goes.
Object.assign(controls, { enableDamping: true, enablePan: false, minDistance: 0.55, maxDistance: 1.1, minAzimuthAngle: -0.55, maxAzimuthAngle: 0.55, minPolarAngle: Math.PI / 2 - 0.55, maxPolarAngle: Math.PI / 2 - 0.08 });

const model = await (await fetch(new URL("./assets/jade.neural", import.meta.url))).arrayBuffer();
const shading = enableNeuralShading(renderer, { model, conditions });
shading.ready.then(there => console.log(there ? `the network runs on: ${shading.stats.units}` : `drawn by three.js alone: ${shading.stats.reason}`));
addEventListener("keydown", e => { if (e.code === "Space" && !e.repeat) shading.enabled = !shading.enabled; });
addEventListener("dblclick", () => { shading.enabled = !shading.enabled; });

const resize = () => {
  // The network's picture is 16:9, whatever the window is.
  const width = Math.min(innerWidth, innerHeight * 16 / 9);
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(width, width * 9 / 16);
};
addEventListener("resize", resize);
resize();
renderer.setAnimationLoop(t => {
  setLamp(Math.sin(t / 4000) * 0.6, 0.75 + Math.sin(t / 7000) * 0.25);
  controls.update();
  renderer.render(scene, camera);
});
