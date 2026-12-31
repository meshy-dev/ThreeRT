// Stains as copies of a flat square on wet ground: rays that hit the ground look for them with a second query. With
// everything that `with` names, the rays also meet what makes their shader large. `with=layer` is the smallest scene known
// whose shader hung an M4 Max: with ThreeRT 0.3.0, where Metal's compiler left a call in it. On such a version, without
// renderer/third_party/wgpu-hal/src/metal/inline.rs, it can stop the whole computer.
//
//   node tools/build.ts --renderer hybrid --entry webgpu/sample/decals.ts
//
// The query of the page:
//   ?copies=1    of every kind of stain   &kinds=1  up to 4
//   &from=1      the first traced frame with a stain, so that its shader comes in the middle
//   &far=0       metres from the origin   &crowd=0  small stones around
//   &programs=0  more materials with programs of their own, up to 12
//   &with=cut,layer,maps,sky,hit,cloth
//      cut    leaves with holes, so that rays ask about what they meet
//      layer  water that shows the ground, with stains below it: rays pass sheets, and the air has light of its own
//      maps   textures and normal maps on the ground and the blocks
//      sky    an environment for the rays that meet nothing
//      hit    the stains have a plain material for the rays beside the one that is drawn
//      cloth  a mesh whose vertex program moves it
import * as T from "three/webgpu";
import { attribute, color, mix, positionLocal, positionWorld, sin, texture, time, uv, vec3 } from "three/tsl";

const query = new URLSearchParams(location.search), number = (name: string, other: number) => {
  const value = Number(query.get(name) ?? other);
  if (!(value >= 0)) throw new Error(`Not a number: ${name}=${query.get(name)}`);
  return value;
};
const parts = ["cut", "layer", "maps", "sky", "hit", "cloth"], has = new Set((query.get("with") ?? "").split(",").filter(Boolean));
for (const part of has) if (!parts.includes(part)) throw new Error(`Unknown part: ${part}`);
const copies = Math.min(512, number("copies", 1)), kinds = Math.min(4, number("kinds", 1)), from = number("from", 1);
const far = number("far", 0), crowd = number("crowd", 0), programs = Math.min(12, number("programs", 0));

const renderer = new T.WebGPURenderer({ antialias: false });
document.body.appendChild(renderer.domElement);
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = T.ACESFilmicToneMapping;
const scene = new T.Scene();
scene.background = new T.Color(0x8fb4d6);
const world = new T.Group();
world.position.set(far, 0, -far);
scene.add(world);
const camera = new T.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 400);
camera.position.set(4.5 + far, 2.4, 7.5 - far);
camera.lookAt(far, 0.4, -far);
const sun = new T.DirectionalLight(0xfff0d8, 3);
sun.position.set(-6 + far, 9, 4 - far);
sun.target.position.set(far, 0, -far);
sun.castShadow = true;
scene.add(sun, sun.target, new T.HemisphereLight(0xcfe4ff, 0x4a4438, 0.8));

/** A picture of `size` texels each way. */
function picture(size: number, texel: (u: number, v: number) => number[], srgb = false) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++)
    data.set(texel((x + 0.5) / size, (y + 0.5) / size).map(value => Math.max(0, Math.min(255, Math.round(255 * value)))), 4 * (size * y + x));
  const map = new T.DataTexture(data, size, size);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter;
  map.minFilter = T.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  if (srgb) map.colorSpace = T.SRGBColorSpace;
  map.needsUpdate = true;
  return map;
}
function put(name: string, geometry: T.BufferGeometry, material: T.Material, x: number, y: number, z: number) {
  const mesh = new T.Mesh(geometry, material);
  mesh.name = name;
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.position.set(x, y, z);
  world.add(mesh);
  return mesh;
}
function scatter(name: string, geometry: T.BufferGeometry, material: T.Material, count: number, place: (i: number, m: T.Matrix4) => void) {
  const mesh = new T.InstancedMesh(geometry, material, count), m = new T.Matrix4();
  for (let i = 0; i < count; i++) {
    place(i, m);
    mesh.setMatrixAt(i, m);
  }
  mesh.name = name;
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  world.add(mesh);
}
const flat = (width: number, depth: number) => new T.PlaneGeometry(width, depth).rotateX(-Math.PI / 2);
const wave = (u: number, n: number) => 0.5 + 0.5 * Math.sin(2 * Math.PI * n * u);

const soil = new T.MeshStandardMaterial({ color: 0x6b5a41, roughness: 0.9 });
if (has.has("maps")) {
  soil.map = picture(128, (u, v) => [0.5 + 0.3 * wave(u, 7), 0.45 + 0.3 * wave(v, 5), 0.4, 1], true);
  soil.normalMap = picture(64, (u, v) => [0.4 + 0.2 * wave(u, 6), 0.4 + 0.2 * wave(v, 6), 1, 1]);
  soil.roughnessMap = picture(256, (u, v) => [0, 0.3 + 0.6 * wave(u + v, 3), 0, 1]);
}
put("Ground", flat(40, 40), soil, 0, 0, 0);
if (has.has("layer")) {
  const water = new T.MeshPhysicalNodeMaterial({ color: 0x1d4650, roughness: 0.05, transparent: true, opacity: 0.6, depthWrite: false });
  water.opacityNode = mix(0.45, 0.75, sin(positionWorld.x.mul(2)).mul(0.5).add(0.5));
  put("Water", flat(40, 9), water, 0, 0.08, 1).castShadow = false;
} else put("Water", flat(40, 6), new T.MeshStandardMaterial({ color: 0x1d4650, roughness: 0.06, metalness: 0.1 }), 0, 0.02, -5);
for (const [x, z, h, c] of [[-2.2, -1, 2.2, 0xb0744a], [0.2, -2.4, 1.4, 0x8a8f98], [2.3, -0.8, 0.8, 0x6d8a4c]]) {
  const m = new T.MeshStandardMaterial({ color: c, roughness: 0.3 });
  if (has.has("maps")) m.map = picture(32, (u, v) => [wave(u, 2 + x), wave(v, 2), 0.5, 1], true);
  put("Block", new T.BoxGeometry(1.1, h, 1.1), m, x, h / 2, z);
}
for (let i = 0; i < programs; i++) {
  const m = new T.MeshPhysicalNodeMaterial({ roughness: 0.4 }), stripes = sin(positionWorld.y.mul(9 + i)).mul(0.5).add(0.5);
  m.colorNode = mix(color(0x203040 + 0x0a1420 * i), vec3(0.8), i % 2 ? stripes : stripes.mul(stripes).add(uv().x));
  if (i % 3 === 0) m.clearcoatNode = stripes;
  if (i % 4 === 0) m.roughnessNode = stripes.mul(0.6).add(0.1);
  put("Post", new T.CylinderGeometry(0.12, 0.12, 1.6, 12), m, -4 + 0.75 * i, 0.8, -3.6);
}
if (has.has("sky")) {
  const sky = picture(64, (_, v) => [0.35 + 0.3 * v, 0.5 + 0.2 * v, 0.65 + 0.2 * v, 1], true);
  sky.mapping = T.EquirectangularReflectionMapping;
  scene.environment = scene.background = sky;
}
if (has.has("cut")) {
  const leaf = picture(64, (u, v) => [0.3, 0.5, 0.2, wave(u, 3) * wave(v, 3) * 2.2], true);
  const leaves = new T.MeshStandardMaterial({ map: leaf, alphaTest: 0.5, side: T.DoubleSide, roughness: 0.8 });
  scatter("Leaves", new T.PlaneGeometry(0.7, 1.1), leaves, 600, (i, m) =>
    m.makeRotationY(i * 2.4).setPosition(Math.cos(i * 2.4) * Math.sqrt(i) * 0.55, 0.5, Math.sin(i * 2.4) * Math.sqrt(i) * 0.55 - 5));
}
if (has.has("cloth")) {
  const dyed = new T.MeshStandardNodeMaterial({ color: 0xc0392b, roughness: 0.9, side: T.DoubleSide });
  dyed.positionNode = positionLocal.add(vec3(0, 0, sin(positionLocal.x.mul(4).add(time.mul(3))).mul(0.06)));
  put("Cloth", new T.PlaneGeometry(1.2, 0.7, 24, 12), dyed, 0.6, 1.6, 0.8);
}
if (crowd) {
  const side = Math.ceil(Math.sqrt(crowd)), step = 38 / side;
  scatter("Stones", new T.BoxGeometry(0.06, 0.06, 0.06), new T.MeshStandardMaterial({ color: 0x777066, roughness: 0.8 }), crowd,
    (i, m) => m.makeTranslation((i % side - side / 2) * step, 0.03, (Math.floor(i / side) - side / 2) * step));
}

const spot = picture(64, (u, v) => [1, 1, 1, 1.6 * (1 - 2 * Math.hypot(u - 0.5, v - 0.5))]);
const stains = Array.from({ length: kinds }, (_, k) => {
  const geometry = flat(1, 1), hex = [0x4a0d0d, 0x1f1914, 0x5a4630, 0x222222][k], most = 512;
  geometry.setAttribute("strength", new T.InstancedBufferAttribute(new Float32Array(most).fill(0.9), 1));
  const drawn = new T.MeshBasicNodeMaterial({ color: hex, transparent: true, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
  drawn.opacityNode = texture(spot, uv()).a.mul(attribute("strength", "float"));
  if (has.has("hit")) drawn.userData.threeRTHitMaterial =
    new T.MeshStandardNodeMaterial({ color: hex, roughness: 0.88, transparent: true, opacity: 0.72, depthWrite: false });
  const stain = new T.InstancedMesh(geometry, drawn, most), m = new T.Matrix4(), turn = new T.Quaternion(), up = new T.Vector3(0, 1, 0);
  for (let i = 0; i < most; i++) {
    const s = 0.8 + 0.4 * ((i * 7 + k) % 5) / 5, a = i * 2.4 + k, r = Math.sqrt(i) * 0.6;
    stain.setMatrixAt(i, m.compose(new T.Vector3(Math.cos(a) * r + k * 0.3, 0.012, Math.sin(a) * r + 1), turn.setFromAxisAngle(up, a), new T.Vector3(s, 1, s)));
    stain.setColorAt(i, new T.Color(1, 1, 1));
  }
  stain.name = `Stain ${k}`;
  stain.count = 0;
  stain.visible = false;
  stain.frustumCulled = false;
  stain.renderOrder = 1.5 + 0.1 * k;
  stain.userData.threeRTDecal = true;
  world.add(stain);
  return stain;
});

type Stats = { rasterReason: string | null; instances: number; decalGroups: number; maskedGroups: number; transparentGroups: number;
  materialPrograms: number; reflectionGuide: boolean; thinReflections: boolean; lightVolume: boolean; tracedSky: boolean } | null;
const stats = () => (renderer as unknown as { getHybridStats?(): Stats }).getHybridStats?.() ?? null;
let traced = 0;
await renderer.setAnimationLoop(() => {
  const number = traced + 1, here = number >= from, says = number <= 3 || number >= from && number <= from + 4 || number % 20 === 0;
  for (const stain of stains) {
    stain.count = here ? copies : 0;
    stain.visible = here && copies > 0;
  }
  // The last line before a hang says which frame it was.
  if (says) console.log(`[decals] frame ${number}: ${here ? copies * kinds : 0} stains`);
  renderer.render(scene, camera);
  const s = stats();
  if (says) console.log(`[decals] frame ${number}: ${s ? s.rasterReason ?? `traced, ${s.instances} meshes, ${s.decalGroups} decal groups, ${s.maskedGroups} with holes, ` +
    `${s.transparentGroups} transparent, ${s.materialPrograms} programs${s.reflectionGuide ? ", guide" : ""}${s.thinReflections ? ", thin reflections" : ""}` +
    `${s.lightVolume ? ", light in the air" : ""}${s.tracedSky ? ", sky" : ""}` : "no rays"}`);
  if (s && !s.rasterReason) traced++;
});
