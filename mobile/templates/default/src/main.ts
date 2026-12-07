// A three.js app, as you would write it for the web. ThreeRT runs it natively on iOS and Android:
// `threert dev` to see it on your phone, `threert run ios|android` to install it as an app.
import * as THREE from "three/webgpu";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101418);
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 100);
camera.position.set(2.6, 1.8, 3.4);

scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x20242a, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2.4);
sun.position.set(3, 5, 2);
scene.add(sun);

const cube = new THREE.Mesh(
  new THREE.BoxGeometry(1.2, 1.2, 1.2),
  new THREE.MeshStandardMaterial({ color: 0xff6a3d, roughness: 0.35, metalness: 0.1 }),
);
scene.add(cube);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

// tap the cube: it jumps
const raycaster = new THREE.Raycaster();
let jump = 0;
renderer.domElement.addEventListener("click", (e: MouseEvent) => {
  const p = new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(p, camera);
  if (raycaster.intersectObject(cube).length) jump = 1;
});

addEventListener("resize", () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

const timer = new THREE.Timer();
renderer.setAnimationLoop((t: number) => {
  timer.update(t);
  const dt = timer.getDelta();
  cube.rotation.x += dt * 0.5;
  cube.rotation.y += dt * 0.8;
  jump = Math.max(0, jump - dt * 2);
  cube.position.y = Math.sin(jump * Math.PI) * 0.8;
  controls.update();
  renderer.render(scene, camera);
});
