// Firefly Field: steer a lantern across a meadow at dusk and catch fireflies
// before the time runs out. A starting point for a ThreeRT game: replace the
// scene and rules, keep the shape (load files, make the renderer, draw HUD,
// read input, loop on requestAnimationFrame).
import * as THREE from "three/webgpu";
import { createSteering } from "./input.ts";

interface Field {
  seconds: number;
  fireflies: number;
  radius: number;
  speed: number;
  dash: { speed: number; seconds: number; cooldown: number };
}

const hud = ThreeRT.extensions.get("pocket")!.hooks;
const AMBER = 0xffb45e, IVORY = 0xf3e7c9, MOSS = 0x1e2a22;

async function main() {
  // Files beside the bundle load by relative URL, as on a web server.
  const field: Field = await (await fetch("assets/field.json")).json();

  const renderer = await ThreeRT.createRenderer({ prefer: ["raster"], fallback: "throw" }, { antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  renderer.setPixelRatio(Math.round(innerHeight * devicePixelRatio) / innerHeight);
  await renderer.init();

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(MOSS);
  scene.fog = new THREE.Fog(MOSS, 16, 40);
  const camera = new THREE.PerspectiveCamera(48, innerWidth / innerHeight, 0.1, 100);
  scene.add(new THREE.HemisphereLight(0xffd9a8, 0x2a3a22, 1.3));
  const sun = new THREE.DirectionalLight(0xff9f5a, 2.4);
  sun.position.set(-9, 7, 5);
  scene.add(sun);

  const random = seeded(7);
  const groundMaterial = new THREE.MeshStandardMaterial({ color: 0x9db06a, roughness: 1 });
  const ground = new THREE.Mesh(new THREE.CircleGeometry(field.radius + 40, 96), groundMaterial);
  ground.rotation.x = -Math.PI / 2;
  scene.add(ground);
  new THREE.ImageBitmapLoader().loadAsync("assets/meadow.png").then(bitmap => {
    const map = new THREE.Texture(bitmap as ImageBitmap);
    map.colorSpace = THREE.SRGBColorSpace;
    map.wrapS = map.wrapT = THREE.RepeatWrapping;
    map.repeat.set(19, 19);
    map.flipY = false;
    map.needsUpdate = true;
    groundMaterial.map = map;
    groundMaterial.needsUpdate = true;
  }, error => console.warn("meadow.png did not load", error));

  // Reeds ring the meadow; one instanced draw.
  const reeds = new THREE.InstancedMesh(new THREE.ConeGeometry(0.07, 1.4, 5), new THREE.MeshStandardMaterial({ color: 0x7c8a3c, roughness: 0.9 }), 420);
  const place = new THREE.Object3D();
  for (let i = 0; i < reeds.count; i++) {
    const angle = random() * Math.PI * 2, distance = field.radius + 0.5 + random() * 6;
    place.position.set(Math.cos(angle) * distance, 0.6, Math.sin(angle) * distance);
    place.rotation.set((random() - 0.5) * 0.4, 0, (random() - 0.5) * 0.4);
    place.scale.setScalar(0.6 + random() * 0.9);
    place.updateMatrix();
    reeds.setMatrixAt(i, place.matrix);
  }
  scene.add(reeds);
  const stoneGeometry = new THREE.DodecahedronGeometry(0.6);
  const stoneMaterial = new THREE.MeshStandardMaterial({ color: 0x8d8574, roughness: 0.8, flatShading: true });
  for (let i = 0; i < 9; i++) {
    const stone = new THREE.Mesh(stoneGeometry, stoneMaterial);
    const angle = random() * Math.PI * 2, distance = 4 + random() * (field.radius - 5);
    stone.position.set(Math.cos(angle) * distance, 0.1, Math.sin(angle) * distance);
    stone.scale.set(0.6 + random(), 0.4 + random() * 0.5, 0.6 + random());
    stone.rotation.y = random() * Math.PI;
    scene.add(stone);
  }

  const lantern = new THREE.Group();
  lantern.add(new THREE.Mesh(new THREE.SphereGeometry(0.34, 24, 16), new THREE.MeshStandardMaterial({ color: 0x3a2410, emissive: AMBER, emissiveIntensity: 2.2 })));
  const glow = new THREE.PointLight(AMBER, 9, 9, 1.6);
  lantern.add(glow);
  scene.add(lantern);

  const flyGeometry = new THREE.SphereGeometry(0.13, 12, 8);
  const flyMaterial = new THREE.MeshStandardMaterial({ color: 0x2b2c12, emissive: 0xdcff6e, emissiveIntensity: 3 });
  const flies = Array.from({ length: field.fireflies }, () => {
    const mesh = new THREE.Mesh(flyGeometry, flyMaterial);
    scene.add(mesh);
    return { mesh, phase: random() * 10, home: new THREE.Vector2() };
  });

  const steering = createSteering(hud);
  const velocity = new THREE.Vector2(), position = new THREE.Vector2();
  let state: "ready" | "playing" | "over" = "ready";
  let left = field.seconds, caught = 0, dashUntil = 0, dashReady = 0, clock = 0;
  let best = Number(localStorage.getItem("best") ?? 0) || 0;

  function scatter(fly: (typeof flies)[number]) {
    do {
      const angle = random() * Math.PI * 2, distance = Math.sqrt(random()) * (field.radius - 1);
      fly.home.set(Math.cos(angle) * distance, Math.sin(angle) * distance);
    } while (fly.home.distanceTo(position) < 4);
  }

  // HUD: the score line is always there; each state adds its own controls.
  const score = hud.label(32, 22, 300, 40, "", 5, IVORY);
  const timer = hud.label(628, 22, 300, 40, "", 5, IVORY);
  let screen: { remove(): void }[] = [];
  const clear = () => { for (const c of screen) c.remove(); screen = []; };
  const refresh = () => {
    score.setText(state === "ready" ? `Best ${best}` : `${caught} caught`);
    timer.setText(state === "playing" ? `${Math.ceil(left)} s` : "");
  };
  function card(title: string, detail: string, action: string) {
    clear();
    screen.push(
      hud.panel(250, 150, 460, 230, 0x12180f, 22, 0.82),
      hud.label(250, 180, 460, 44, title, 6, IVORY, true),
      hud.label(270, 232, 420, 30, detail, 2, 0xcbbf9e, true),
      hud.button(370, 296, 220, "a", action, start, AMBER),
    );
    refresh();
  }
  function start() {
    clear();
    state = "playing";
    left = field.seconds;
    caught = 0;
    position.set(0, 0);
    velocity.set(0, 0);
    for (const fly of flies) scatter(fly);
    // A tap on it or the controller's A: the same button.
    screen.push(hud.button(steering.touch ? 760 : 740, 452, steering.touch ? 170 : 190, "a", "Dash", dash, AMBER));
    refresh();
  }
  function dash() {
    if (state !== "playing" || clock < dashReady) return;
    dashUntil = clock + field.dash.seconds;
    dashReady = clock + field.dash.cooldown;
  }
  function finish() {
    state = "over";
    if (caught > best) { best = caught; localStorage.setItem("best", String(best)); }
    card("Time!", `You caught ${caught}  ·  best ${best}`, "Play again");
  }
  card("Firefly Field", `Catch fireflies for ${field.seconds} seconds`, "Start");
  for (const fly of flies) scatter(fly);

  let last = 0;
  const target = new THREE.Vector3(), eye = new THREE.Vector3(0, 9, 11);
  function frame(now: number) {
    const dt = Math.min(0.05, last ? (now - last) / 1000 : 0);
    last = now;
    clock += dt;
    if (state === "playing") {
      const speed = field.speed * (clock < dashUntil ? field.dash.speed : 1);
      velocity.lerp(new THREE.Vector2(steering.x * speed, steering.y * speed), Math.min(1, dt * 6));
      position.addScaledVector(velocity, dt);
      if (position.length() > field.radius) position.setLength(field.radius);
      for (const fly of flies) if (fly.home.distanceTo(position) < 0.9) { caught++; scatter(fly); refresh(); }
      left -= dt;
      if (left <= 0) finish();
      else if (Math.ceil(left) !== Math.ceil(left + dt)) refresh();
    }
    lantern.position.set(position.x, 0.75 + Math.sin(clock * 3) * 0.08, position.y);
    glow.intensity = clock < dashUntil ? 16 : 9;
    for (const fly of flies) {
      const t = clock * 1.7 + fly.phase;
      fly.mesh.position.set(fly.home.x + Math.sin(t) * 0.35, 0.9 + Math.sin(t * 2.3) * 0.25, fly.home.y + Math.cos(t * 0.8) * 0.35);
      fly.mesh.scale.setScalar(0.8 + Math.sin(t * 5) * 0.25);
    }
    target.set(position.x, 0, position.y);
    camera.position.lerp(eye.set(position.x * 0.8, 9, position.y * 0.8 + 11), Math.min(1, dt * 3));
    camera.lookAt(target);
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

/** Repeatable layout: the same meadow every launch. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

main().catch(error => console.error(error?.stack ?? error));
