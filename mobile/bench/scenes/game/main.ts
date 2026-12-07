// game: 300 crates rain onto a platform and pile up; tap to throw a ball and knock them off.
// Each crate that leaves the platform scores a point. Physics is cannon-es (plain JavaScript).
import "../shared/start.ts";
import * as THREE from "three/webgpu";
import * as CANNON from "cannon-es";
import { FrameProbe } from "../shared/bench.ts";

const CRATES = 300;
const BALLS = 16;
const CRATE = 0.5; // edge length, m
const PLATFORM = 12; // edge length, m
const BALL_RADIUS = 0.35;

// A seeded generator, so every run drops the same crates in the same places.
let seed = 0x3b1d;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// --- renderer, scene, camera ---------------------------------------------------------------

const renderer = new THREE.WebGPURenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x8fb8de);
scene.fog = new THREE.Fog(0x8fb8de, 30, 70);

const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.1, 200);
function frameCamera(): void {
  camera.aspect = innerWidth / innerHeight;
  // Back off in portrait so the whole platform stays in view.
  const distance = camera.aspect < 1 ? 15 / camera.aspect ** 0.6 : 15;
  camera.position.set(0, distance * 0.62, distance);
  camera.lookAt(0, 0.8, 0);
  camera.updateProjectionMatrix();
}
frameCamera();

scene.add(new THREE.HemisphereLight(0xe8f0ff, 0x4a4036, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2.6);
sun.position.set(6, 12, 5);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
const s = sun.shadow.camera;
s.left = s.bottom = -9;
s.right = s.top = 9;
s.near = 1;
s.far = 40;
scene.add(sun);

// --- physics world ------------------------------------------------------------------------

const world = new CANNON.World({ gravity: new CANNON.Vec3(0, -9.82, 0) });
world.broadphase = new CANNON.SAPBroadphase(world);
world.allowSleep = true;
world.defaultContactMaterial.friction = 0.4;
world.defaultContactMaterial.restitution = 0.1;

const platform = new CANNON.Body({
  type: CANNON.Body.STATIC,
  shape: new CANNON.Box(new CANNON.Vec3(PLATFORM / 2, 0.25, PLATFORM / 2)),
  position: new CANNON.Vec3(0, -0.25, 0),
});
world.addBody(platform);

const ground = new THREE.Mesh(
  new THREE.BoxGeometry(PLATFORM, 0.5, PLATFORM),
  new THREE.MeshStandardMaterial({ color: 0x5d6b78, roughness: 0.9 }),
);
ground.position.y = -0.25;
ground.receiveShadow = true;
scene.add(ground);

// --- crates: one instanced mesh, one body each ----------------------------------------------

const crateMesh = new THREE.InstancedMesh(
  new THREE.BoxGeometry(CRATE, CRATE, CRATE),
  new THREE.MeshStandardMaterial({ roughness: 0.6 }),
  CRATES,
);
crateMesh.castShadow = true;
crateMesh.receiveShadow = true;
crateMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
scene.add(crateMesh);

const palette = [0xe76f51, 0xf4a261, 0xe9c46a, 0x2a9d8f, 0x4f8cff, 0xb56cff].map((c) => new THREE.Color(c));
const crateShape = new CANNON.Box(new CANNON.Vec3(CRATE / 2, CRATE / 2, CRATE / 2));
const crates: CANNON.Body[] = [];
const scored: boolean[] = [];

// 25 columns of 12 crates, dropped with a little jitter so the columns topple into piles.
const columns = 5;
for (let i = 0; i < CRATES; i++) {
  const column = i % (columns * columns);
  const level = Math.floor(i / (columns * columns));
  const x = ((column % columns) - (columns - 1) / 2) * 1.3 + (random() - 0.5) * 0.3;
  const z = (Math.floor(column / columns) - (columns - 1) / 2) * 1.3 + (random() - 0.5) * 0.3;
  const body = new CANNON.Body({
    mass: 1,
    shape: crateShape,
    position: new CANNON.Vec3(x, 1 + level * 0.9, z),
    sleepSpeedLimit: 0.15,
    sleepTimeLimit: 0.6,
  });
  body.quaternion.setFromEuler((random() - 0.5) * 0.6, random() * Math.PI, (random() - 0.5) * 0.6);
  world.addBody(body);
  crates.push(body);
  scored.push(false);
  crateMesh.setColorAt(i, palette[i % palette.length]);
}

// --- balls: a small pool that the player throws ----------------------------------------------

const ballMesh = new THREE.InstancedMesh(
  new THREE.SphereGeometry(BALL_RADIUS, 24, 16),
  new THREE.MeshStandardMaterial({ color: 0xf8f8f8, roughness: 0.25, metalness: 0.2 }),
  BALLS,
);
ballMesh.castShadow = true;
ballMesh.count = 0;
ballMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
scene.add(ballMesh);

const ballShape = new CANNON.Sphere(BALL_RADIUS);
const balls: CANNON.Body[] = [];
let thrown = 0;

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

function throwBall(clientX: number, clientY: number): void {
  pointer.set((clientX / innerWidth) * 2 - 1, -(clientY / innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointer, camera);
  const dir = raycaster.ray.direction;
  let ball = balls[thrown % BALLS];
  if (!ball) {
    ball = new CANNON.Body({ mass: 4, shape: ballShape });
    balls.push(ball);
    world.addBody(ball);
  }
  ball.position.set(camera.position.x + dir.x, camera.position.y + dir.y, camera.position.z + dir.z);
  ball.velocity.set(dir.x * 24, dir.y * 24, dir.z * 24);
  ball.angularVelocity.set(0, 0, 0);
  ball.wakeUp();
  thrown++;
  ballMesh.count = balls.length;
}

renderer.domElement.addEventListener("pointerdown", (e) => throwBall(e.clientX, e.clientY));

// --- HUD -----------------------------------------------------------------------------------

const hud = document.createElement("div");
hud.style.cssText =
  "position:fixed;left:0;right:0;top:max(12px,env(safe-area-inset-top));text-align:center;" +
  "font:600 20px/1.3 system-ui,sans-serif;color:#fff;text-shadow:0 1px 3px #0008;pointer-events:none";
document.body.appendChild(hud);
let score = 0;
function showScore(): void {
  hud.textContent = `Score ${score}  ·  tap to throw`;
}
showScore();

// --- loop ----------------------------------------------------------------------------------

addEventListener("resize", () => {
  frameCamera();
  renderer.setSize(innerWidth, innerHeight);
});

const dummy = new THREE.Object3D();
function sync(mesh: THREE.InstancedMesh, bodies: CANNON.Body[]): void {
  for (let i = 0; i < bodies.length; i++) {
    const b = bodies[i];
    dummy.position.set(b.position.x, b.position.y, b.position.z);
    dummy.quaternion.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
  }
  mesh.instanceMatrix.needsUpdate = true;
}

const probe = new FrameProbe(renderer);
renderer.setAnimationLoop((time: number) => {
  probe.begin(time);
  // One fixed 1/60 s step per rendered frame, so every host does the same physics work per frame.
  world.step(1 / 60);

  for (let i = 0; i < CRATES; i++) {
    const b = crates[i];
    if (!scored[i] && b.position.y < -1) {
      scored[i] = true;
      score++;
      showScore();
    }
    if (scored[i] && b.position.y < -30 && b.world) world.removeBody(b); // out of sight: stop simulating it
  }

  sync(crateMesh, crates);
  if (balls.length) sync(ballMesh, balls);
  renderer.render(scene, camera);
  probe.end(true);
});
