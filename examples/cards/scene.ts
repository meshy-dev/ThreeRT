// The golem and the ground it stands on. `main.ts` draws them in a browser and `console.ts` on a console.
import * as THREE from "three";
import { battle } from "./battle";

export const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 60);
scene.fog = new THREE.FogExp2(0x141626, 0.045);
scene.add(new THREE.HemisphereLight(0x8ea4d8, 0x2a2018, 1.1));
const sun = new THREE.DirectionalLight(0xffd9a8, 2.6);
sun.position.set(3, 5, 4);
scene.add(sun);

const rock = new THREE.MeshStandardMaterial({ color: 0x8d8578, roughness: 0.85, flatShading: true });
const glow = new THREE.MeshStandardMaterial({ color: 0x1a0d08, emissive: 0xff6a2c, emissiveIntensity: 2 });
const golem = new THREE.Group();
function stone(size: number, x: number, y: number, z: number, wide = 1, high = 1): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.DodecahedronGeometry(size, 0), rock);
  mesh.position.set(x, y, z);
  mesh.scale.set(wide, high, 1);
  mesh.rotation.set(x, y * 2, z);
  golem.add(mesh);
  return mesh;
}
stone(0.85, 0, 1.55, 0, 1.15, 1);
stone(0.42, 0, 2.6, 0.15);
const arms = [-1, 1].map(side => {
  stone(0.42, side * 1.15, 2, 0);
  return [stone(0.34, side * 1.35, 1.35, 0.1), stone(0.44, side * 1.42, 0.72, 0.25)];
});
for (const side of [-1, 1]) { stone(0.44, side * 0.5, 0.42, 0, 1, 1.1); }
for (const side of [-1, 1]) {
  const eye = new THREE.Mesh(new THREE.SphereGeometry(0.06, 12, 8), glow);
  eye.position.set(side * 0.14, 2.66, 0.52);
  golem.add(eye);
}
scene.add(golem);
const ground = new THREE.Mesh(new THREE.CylinderGeometry(6, 6.4, 0.5, 48), new THREE.MeshStandardMaterial({ color: 0x3d4a3a, roughness: 1 }));
ground.position.y = -0.25;
scene.add(ground);
for (let n = 0; n < 9; n++) {
  const a = n / 9 * Math.PI * 2 + 0.3, pillar = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.2 + n * 5 % 4 * 0.5, 0.5), rock);
  pillar.position.set(Math.cos(a) * 4.8, 0.6, Math.sin(a) * 4.8);
  pillar.rotation.y = a;
  scene.add(pillar);
}

/** Where the camera is about the golem. A finger moves it. */
export const view = { yaw: 0.35, pitch: 0.16, distance: 8.2 };
export function turn(right: number, down: number): void {
  view.yaw -= right * 4;
  view.pitch = Math.min(1.1, Math.max(-0.02, view.pitch + down * 2.4));
}

let time = 0, seen = 0, struck = 0, fallen = 0;
export function update(seconds: number): void {
  time += seconds;
  if (battle.hits !== seen) { seen = battle.hits; struck = 1; }
  struck = Math.max(0, struck - seconds * 2.2);
  fallen += ((battle.over === "won" ? 1 : 0) - fallen) * Math.min(1, seconds * 4);
  golem.position.set(Math.sin(time * 70) * struck * 0.08, Math.sin(time * 1.6) * 0.04 - fallen * 1.7, -struck * 0.35);
  golem.rotation.x = -struck * 0.18 - fallen * 0.9;
  arms.forEach((arm, n) => arm.forEach((part, k) => { part.position.z = 0.1 + k * 0.15 + Math.sin(time * 1.6 + n * 2) * 0.08; }));
  rock.emissive.setRGB(struck * 0.7, struck * 0.16, struck * 0.05);
  const { yaw, pitch, distance } = view;
  camera.position.set(Math.sin(yaw) * Math.cos(pitch) * distance, 1.5 + Math.sin(pitch) * distance, Math.cos(yaw) * Math.cos(pitch) * distance);
  camera.lookAt(0, 1.35, 0);
}
