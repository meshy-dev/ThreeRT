// The battle in a browser: `threert run web --project examples/cards`.
import { WebGPURenderer } from "three/webgpu";
import { camera, scene, turn, update } from "./scene";

const renderer = new WebGPURenderer({ antialias: true }), canvas = renderer.domElement;
renderer.setClearColor(0x141626);
document.body.append(canvas);
canvas.style.touchAction = "none";
const fit = () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.setSize(innerWidth, innerHeight);
};
fit();
addEventListener("resize", fit);
// The pointers that the HUD left.
canvas.addEventListener("pointerdown", e => canvas.setPointerCapture(e.pointerId));
canvas.addEventListener("pointermove", e => { if (canvas.hasPointerCapture(e.pointerId)) turn(e.movementX / innerWidth, e.movementY / innerHeight); });

let last = performance.now();
renderer.setAnimationLoop(now => {
  update(Math.min(0.1, (now - last) / 1000));
  last = now;
  renderer.render(scene, camera);
});
