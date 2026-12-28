// The records that rays read of the triangles stay on the GPU while objects come and go. A mirror shows the same as one
// that never saw anything else.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

const size = 32, bytes = new Uint8Array(size * size * 4);
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) bytes.set([x * 8, y * 8, (x >> 2 ^ y >> 2) & 1 ? 220 : 40, 255], (y * size + x) * 4);
const map = new T.DataTexture(bytes, size, size);
map.wrapS = map.wrapT = T.RepeatWrapping;
map.magFilter = T.LinearFilter;
map.needsUpdate = true;
/** Leans to the sides, so that a wrong tangent has another shade. */
const dents = new T.DataTexture(Uint8Array.from(bytes, (_, i) => [90 + (i >> 4 & 1) * 80, 150, 230, 255][i & 3]!), size, size);
dents.wrapS = dents.wrapT = T.RepeatWrapping;
dents.needsUpdate = true;

const columns = 12, rows = 8, count = columns * rows;
const plain = new T.MeshStandardMaterial({ map, normalMap: dents, roughness: 0.8 });
const painted = new T.MeshStandardMaterial({ map, vertexColors: true, roughness: 0.8 });
const flat = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 });
/** Every one has triangles of its own: with a texture, with colors or with both, and each fifth in a pose. */
function model(i: number) {
  const g = new T.SphereGeometry(0.2, 8 + i % 7 * 6, 6 + i % 5 * 6), p = g.getAttribute("position"), st = g.getAttribute("uv");
  for (let k = 0; k < st.count; k++) st.setXY(k, st.getX(k) * 2 + i, st.getY(k) + i);
  if (i % 3) g.setAttribute("color", new T.Float32BufferAttribute(Float32Array.from({ length: p.count * 3 }, (_, k) => 0.4 + 0.6 * (k * 7 + i) % 5 / 5), 3));
  const mesh = new T.Mesh(g, [plain, painted, flat][i % 3]!);
  if (i % 5 === 0) {
    g.morphAttributes.position = [new T.Float32BufferAttribute(Float32Array.from(p.array, (v, k) => k % 3 ? v * 0.6 : v * 1.2), 3)];
    mesh.updateMorphTargets();
    mesh.morphTargetInfluences![0] = 1;
  }
  mesh.position.set((i % columns - (columns - 1) / 2) * 0.5, (Math.floor(i / columns) - (rows - 1) / 2) * 0.47, 4);
  return mesh;
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  // They are behind the camera, so only the rays of the mirror see them.
  const scene = new T.Scene(), models = Array.from({ length: count }, (_, i) => model(i)), sun = new T.DirectionalLight(0xffffff, 3);
  sun.position.set(1, 2, -4);
  scene.add(sun, new T.HemisphereLight(0xffffff, 0x445566, 1), ...models,
    new T.Mesh(new T.PlaneGeometry(10, 6), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })));
  const camera = new T.OrthographicCamera(-3.2, 3.2, 2, -2, 0.1, 40);
  camera.position.z = 2;
  const options = { shadows: false, aoSamples: 0, diffuseSamples: 0, reflectionSamples: 1, denoiser: "off", upscaler: "off", rayScale: 1, diagnostics: true } as const;
  const shown: ((i: number) => boolean)[] = [
    i => i < 20,
    // The tables get too small for these,
    () => true,
    // so few leave room that is given back,
    i => i % 7 === 3 || i > 88,
    // and these find holes.
    i => i % 7 !== 1,
    i => i % 2 === 0,
  ];
  const kept = createHybridPass(renderer, options);
  for (const [step, shows] of shown.entries()) {
    for (const [i, m] of models.entries()) m.visible = shows(i);
    // One changes its shape and one its colors, in the middle of the others.
    if (step === 3) for (const [i, key] of [[45, "position"], [46, "color"]] as const) {
      const a = models[i]!.geometry.getAttribute(key);
      for (let k = 0; k < a.count; k++) a.setY(k, a.getY(k) * 0.7);
      a.needsUpdate = true;
    }
    const fresh = createHybridPass(renderer, options);
    for (const [name, pass] of Object.entries({ kept, fresh })) {
      await next();
      pass.resetHistory();
      pass.render(scene, camera);
      const s = pass.stats;
      check(s.active && !s.skippedMeshes && !s.partialMaterials && !s.fallbackMaterials, `${name} ${step} ${JSON.stringify([s, pass.diagnostics])}`);
      check(name === "fresh" || step !== 2 || !s.normalUploadBytes, `${s.normalUploadBytes} bytes written again for normals that stay`);
      __native.sys.shot(`${__THREERT_SHOT_DIR__}/tables-${name}-${step}.png`);
    }
    fresh.dispose();
  }
  kept.dispose();
  console.log("hit table checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
