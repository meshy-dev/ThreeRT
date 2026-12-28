// Lamplight: a room at night and one lamp. A starting point for a ray traced game: replace the scene and what a finger
// does, keep the shape (load files, make the renderer, read pointers, loop).
//
// It is plain three.js. ThreeRT traces the lamp's shadows and what the floor, the brass and the glass mirror; on a GPU
// without ray queries, or with the button off, three.js draws the same scene with a shadow map.
import * as THREE from "three/webgpu";

interface Room { wall: string; floor: string; lamp: { color: string; candela: number; height: number }; exposure: number }

// Files of the asset folder load by relative URL, as on a web server.
const room: Room = await (await fetch("assets/room.json")).json();

const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = room.exposure;
renderer.shadowMap.enabled = true;
document.body.prepend(renderer.domElement);
await renderer.init();

const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(42, 1, 0.1, 60);
scene.background = new THREE.Color(0x0a0806);
scene.add(new THREE.HemisphereLight(0xb9c6d6, 0x54483a, 0.55));

function add(geometry: THREE.BufferGeometry, material: THREE.Material, x: number, y: number, z: number) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  mesh.castShadow = mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
}
const matt = (color: THREE.ColorRepresentation, roughness = 0.85) => new THREE.MeshStandardMaterial({ color, roughness });

const HALF = 5;
const floor = add(new THREE.BoxGeometry(2 * HALF, 0.1, 2 * HALF), matt(room.floor, 0.1), 0, -0.05, 0);
add(new THREE.BoxGeometry(2 * HALF, 4, 0.1), matt(room.wall), 0, 2, -HALF);
add(new THREE.BoxGeometry(0.1, 4, 2 * HALF), matt(room.wall), -HALF, 2, 0);
add(new THREE.BoxGeometry(0.1, 4, 2 * HALF), matt(room.wall), HALF, 2, 0);

add(new THREE.SphereGeometry(0.7, 64, 32), new THREE.MeshStandardMaterial({ color: 0xd9a441, metalness: 1, roughness: 0.08 }), -1.7, 0.7, -0.9);
add(new THREE.SphereGeometry(0.5, 64, 32), new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.02, transmission: 1, ior: 1.5, thickness: 1 }), 0.5, 0.5, 1.1);
add(new THREE.CylinderGeometry(0.55, 0.6, 0.9, 48), matt(0x3f5a55, 0.5), 1.8, 0.45, -1.2);
const knot = add(new THREE.TorusKnotGeometry(0.42, 0.13, 160, 24), matt(0xe9dfcc, 0.35), 1.8, 1.65, -1.2);
for (let i = 0; i < 7; i++) add(new THREE.BoxGeometry(0.16, 2.6, 0.16), matt(0x6b4c35, 0.6), -4.2 + 1.4 * i, 1.3, -4.3);

const lamp = new THREE.PointLight(room.lamp.color, room.lamp.candela, 0, 2);
lamp.castShadow = true;
lamp.shadow.mapSize.set(1024, 1024);
lamp.shadow.bias = -0.002;
const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.09, 24, 16), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: room.lamp.color, emissiveIntensity: 12 }));
lamp.add(bulb);
lamp.position.set(-0.2, room.lamp.height, 0.4);
scene.add(lamp);

// One finger: a tap puts the lamp there, a drag turns the camera.
const goal = lamp.position.clone(), look = { yaw: 0.25, pitch: 0.3, distance: 7.2 }, ray = new THREE.Raycaster();
const hint = document.getElementById("hint")!;
let finger: { id: number; x: number; y: number; moved: number } | undefined;
const canvas = renderer.domElement;
canvas.addEventListener("pointerdown", e => { finger ??= { id: e.pointerId, x: e.clientX, y: e.clientY, moved: 0 }; });
addEventListener("pointermove", e => {
  if (e.pointerId !== finger?.id) return;
  const dx = e.clientX - finger.x, dy = e.clientY - finger.y;
  finger.moved += Math.hypot(dx, dy);
  finger.x = e.clientX;
  finger.y = e.clientY;
  look.yaw = THREE.MathUtils.clamp(look.yaw - dx * 0.005, -0.62, 0.62);
  look.pitch = THREE.MathUtils.clamp(look.pitch + dy * 0.004, 0.08, 0.9);
});
addEventListener("pointercancel", e => { if (e.pointerId === finger?.id) finger = undefined; });
addEventListener("pointerup", e => {
  if (e.pointerId !== finger?.id) return;
  const tap = finger.moved < 10;
  finger = undefined;
  hint.classList.add("gone");
  if (!tap) return;
  ray.setFromCamera(new THREE.Vector2((2 * e.clientX) / innerWidth - 1, 1 - (2 * e.clientY) / innerHeight), camera);
  const hit = ray.intersectObject(floor)[0];
  if (hit) goal.set(THREE.MathUtils.clamp(hit.point.x, -HALF + 0.6, HALF - 0.6), room.lamp.height, THREE.MathUtils.clamp(hit.point.z, -HALF + 1, HALF - 0.6));
});

// An app of its own shows no switch for ray tracing: that is up to the game. The choice is kept for the next start.
const rays = document.getElementById("rays") as HTMLButtonElement, tracing = renderer.rayTracing;
if (tracing?.available) {
  const label = () => { rays.textContent = `Ray tracing ${tracing.enabled ? "on" : "off"}`; };
  label();
  rays.hidden = false;
  rays.addEventListener("click", () => { tracing.enabled = !tracing.enabled; label(); });
}

function size() {
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
size();
addEventListener("resize", size);

const target = new THREE.Vector3(0, 0.85, -0.4);
let last = 0;
renderer.setAnimationLoop((now: number) => {
  const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
  last = now;
  knot.rotation.y += 0.4 * dt;
  lamp.position.lerp(goal, 1 - Math.exp(-6 * dt));
  camera.position.setFromSphericalCoords(look.distance, Math.PI / 2 - look.pitch, look.yaw).add(target);
  camera.lookAt(target);
  renderer.render(scene, camera);
});
