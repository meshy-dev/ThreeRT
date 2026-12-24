// Rock Yard: run and jump around a small yard and collect the coins. An ordinary three.js game with ordinary physics.
// It knows nothing of the live editor.
import * as THREE from "three/webgpu";
import { color, mix, positionLocal, sin } from "three/tsl";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import RAPIER from "@dimforge/rapier3d-compat";

const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setPixelRatio(devicePixelRatio);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);
await renderer.init();
await RAPIER.init();

const scene = new THREE.Scene();
scene.background = new THREE.Color("#a9cbe0");
scene.fog = new THREE.Fog("#a9cbe0", 25, 60);
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 100);
scene.add(new THREE.HemisphereLight("#dcecff", "#6d6552", 1.4));
const sun = new THREE.DirectionalLight("#fff1d6", 3.2);
sun.position.set(-6, 11, 7);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
for (const side of ["left", "bottom"] as const) sun.shadow.camera[side] = -12;
for (const side of ["right", "top"] as const) sun.shadow.camera[side] = 12;
scene.add(sun);

const world = new RAPIER.World({ x: 0, y: -18, z: 0 });

// The ground and the fence are made in code.
const ground = new THREE.Mesh(new THREE.BoxGeometry(24, 0.5, 18), new THREE.MeshStandardMaterial({ color: "#7c8f5a", roughness: 0.95 }));
ground.name = "Ground";
ground.position.y = -0.25;
ground.receiveShadow = true;
scene.add(ground);
world.createCollider(RAPIER.ColliderDesc.cuboid(12, 0.25, 9).setTranslation(0, -0.25, 0));

const postGeometry = new THREE.CylinderGeometry(0.09, 0.11, 1.1, 10);
const postMaterial = new THREE.MeshStandardMaterial({ color: "#8a6a48", roughness: 0.85 });
for (let x = -11; x <= 11; x += 2) {
  const post = new THREE.Mesh(postGeometry, postMaterial);
  post.name = "Post";
  post.position.set(x, 0.55, -7.5);
  post.castShadow = true;
  scene.add(post);
}

const loader = new GLTFLoader();
const [rock, crate, lantern, mushroom, sprout] = await Promise.all(
  ["rock", "crate", "lantern", "mushroom", "sprout"].map(name => loader.loadAsync(`assets/${name}.glb`)));

function place(gltf: GLTF, name: string, x: number, y: number, z: number, clone = false) {
  const object = clone ? gltf.scene.clone() : gltf.scene;
  object.name = name;
  object.position.set(x, y, z);
  object.traverse(o => { o.castShadow = o.receiveShadow = true; });
  scene.add(object);
  return object;
}

/** A collider with the exact surface of every mesh in an object. */
function solid(object: THREE.Object3D) {
  object.updateMatrixWorld(true);
  object.traverse(o => {
    if (!(o instanceof THREE.Mesh)) return;
    const position = o.geometry.getAttribute("position"), v = new THREE.Vector3(), points = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i++) v.fromBufferAttribute(position, i).applyMatrix4(o.matrixWorld).toArray(points, i * 3);
    world.createCollider(RAPIER.ColliderDesc.trimesh(points, Uint32Array.from(o.geometry.index!.array)));
  });
}

const rockA = place(rock, "rock-a", -2.4, 0, -0.6);
const rockB = place(rock, "rock-b", 2.7, 0.78, -1.4, true);
rockB.rotation.set(0.25, 0.5, Math.PI / 2);
rockB.scale.setScalar(1.2);
solid(rockA);
solid(rockB);
solid(place(lantern, "lantern", 0.4, 0, -3.4));
solid(place(mushroom, "mushroom-a", -4.6, 0, 1.6));
solid(place(mushroom, "mushroom-b", 4.9, 0, 1.3, true));

const crates = [[1.1, 0, 1.6], [2.05, 0, 1.75], [1.5, 0.9, 1.65]].map(([x, y, z], i) => {
  const mesh = place(crate, `crate-${"abc"[i]}`, x, y, z, i > 0);
  const size = new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3());
  const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y + size.y / 2, z));
  world.createCollider(RAPIER.ColliderDesc.cuboid(size.x / 2, size.y / 2, size.z / 2).setDensity(0.6), body);
  return { mesh, body, lift: size.y / 2 };
});

place(sprout, "sprout", -0.9, 0, 1.9);
const mixer = new THREE.AnimationMixer(sprout.scene);
const sway = mixer.clipAction(sprout.animations[0]).play();

const coins = [[-2.4, 2.1, -0.6], [2.7, 2.6, -1.4], [-6, 0.7, -3], [6.5, 0.7, -3.5], [0.4, 0.7, 4.5]].map(([x, y, z]) => {
  const coin = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.06, 24), new THREE.MeshStandardMaterial({ color: "#f2c14e", metalness: 0.9, roughness: 0.25 }));
  coin.name = "Coin";
  coin.position.set(x, y, z);
  coin.rotation.z = Math.PI / 2;
  coin.castShadow = true;
  scene.add(coin);
  return coin;
});

/** The prize for the last coin. Its shader is compiled before it appears, so that the game does not stutter. */
let trophy: THREE.Mesh | undefined;
async function win(stripes = 28) {
  const candy = new THREE.MeshStandardNodeMaterial({ roughness: 0.2 });
  candy.colorNode = mix(color("#ff5fa2"), color("#fff4f8"), sin(positionLocal.y.add(positionLocal.x).mul(stripes)).mul(4).clamp(0, 1));
  const prize = new THREE.Mesh(new THREE.TorusKnotGeometry(0.34, 0.11, 96, 16), candy);
  prize.name = "Trophy";
  prize.position.set(-0.6, 1.5, -1.2);
  prize.castShadow = true;
  await renderer.compileAsync(prize, camera, scene);
  scene.add(trophy = prize);
}

const player = new THREE.Group();
player.name = "Player";
const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.5, 6, 16), new THREE.MeshStandardMaterial({ color: "#d9573f", roughness: 0.5 }));
body.name = "Body";
const eyes = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.1, 0.1), new THREE.MeshStandardMaterial({ color: "#20242b", roughness: 0.2 }));
eyes.name = "Eyes";
eyes.position.set(0, 0.28, 0.24);
for (const m of [body, eyes]) { m.castShadow = true; player.add(m); }
scene.add(player);
const hero = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(-2.4, 0.6, 3.6).lockRotations().setCanSleep(false));
const heroCollider = world.createCollider(RAPIER.ColliderDesc.capsule(0.25, 0.28).setFriction(0.1), hero);

const hud = document.createElement("div");
hud.setAttribute("style", "position:fixed;left:16px;top:14px;font:600 18px system-ui,sans-serif;color:#1f2a24;");
document.body.appendChild(hud);
let score = 0, seconds = 0;
const write = () => { hud.textContent = `Coins ${score} / ${coins.length}   Time ${seconds}`; };
write();
setInterval(() => { seconds++; write(); }, 1000);

const keys = new Set<string>();
addEventListener("keydown", e => keys.add(e.code));
addEventListener("keyup", e => keys.delete(e.code));
addEventListener("blur", () => keys.clear());
addEventListener("resize", () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});

let heading = 0, grounded = false, jumps = 0, wind = 0;
const view = new THREE.Vector3(0, 3.4, 7.4);
camera.position.set(-2.4, 4.4, 11);

function step(dt: number) {
  const x = Number(keys.has("KeyD") || keys.has("ArrowRight")) - Number(keys.has("KeyA") || keys.has("ArrowLeft"));
  const z = Number(keys.has("KeyS") || keys.has("ArrowDown")) - Number(keys.has("KeyW") || keys.has("ArrowUp"));
  const v = hero.linvel(), at = hero.translation(), speed = 4.2 / (Math.hypot(x, z) || 1);
  const down = world.castRay(new RAPIER.Ray(at, { x: 0, y: -1, z: 0 }), 0.62, true, undefined, undefined, heroCollider);
  grounded = !!down;
  const ease = 1 - Math.exp(-(grounded ? 14 : 5) * dt);
  let up = v.y;
  if (grounded && keys.has("Space") && v.y < 1) { up = 8.2; jumps++; }
  hero.setLinvel({ x: v.x + (x * speed - v.x) * ease, y: up, z: v.z + (z * speed - v.z) * ease }, true);
  if (x || z) heading = Math.atan2(x, z);
  world.timestep = dt;
  world.step();

  const p = hero.translation();
  if (p.y < -5) { hero.setTranslation({ x: -2.4, y: 1, z: 3.6 }, true); hero.setLinvel({ x: 0, y: 0, z: 0 }, true); }
  player.position.set(p.x, p.y, p.z);
  player.rotation.y += Math.atan2(Math.sin(heading - player.rotation.y), Math.cos(heading - player.rotation.y)) * Math.min(1, dt * 12);
  for (const c of crates) {
    const t = c.body.translation(), r = c.body.rotation();
    c.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    c.mesh.position.set(0, -c.lift, 0).applyQuaternion(c.mesh.quaternion).add(t as THREE.Vector3);
  }
  for (const c of coins) if (c.visible) {
    c.rotation.y += dt * 2.4;
    if (c.position.distanceTo(player.position) < 0.8) { c.visible = false; score++; write(); if (score === coins.length) void win(); }
  }
  if (trophy) trophy.rotation.y += dt;
  wind += (Math.random() - 0.5) * dt;
  sway.timeScale = 1 + wind * 0.3;
  mixer.update(dt);
  camera.position.lerp(player.position.clone().add(view), 1 - Math.exp(-5 * dt));
  camera.lookAt(player.position.x, player.position.y + 0.4, player.position.z);
}

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  step(Math.min(clock.getDelta(), 0.05));
  renderer.render(scene, camera);
});

// For the browser console, as many games have it.
const all = () => [hero, ...crates.map(c => c.body)].map(b => ({ at: b.translation(), turn: b.rotation(), speed: b.linvel(), spin: b.angvel() }));
export const game = {
  state: () => ({ bodies: all(), grounded, jumps, score, seconds, wind, prize: trophy?.rotation.y, clip: sway.time, scale: sway.timeScale, heading: player.rotation.y,
    camera: camera.position.toArray(), bones: (sprout.scene.getObjectByProperty("isSkinnedMesh", true) as THREE.SkinnedMesh).skeleton.bones.map(b => b.quaternion.toArray()) }),
  win,
  teleport(x: number, y: number, z: number) { hero.setTranslation({ x, y, z }, true); hero.setLinvel({ x: 0, y: 0, z: 0 }, true); },
};
Object.assign(globalThis, { game });
