// The page that teach.ts opens in Chrome: draws every view as the network will get it in the application, and tells the
// path tracer what is in the scene and where it is in each view.
import * as THREE from "three/webgpu";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { layoutFor, NEURAL_LIMITS, NeuralInputs, type Lesson } from "@threert/three/neural";

interface Job { width: number; height: number; views: { set: string; id: number; seed: number }[] }
const send = async (to: string, body: BodyInit) => { if (!(await fetch("/" + to, { method: "POST", body })).ok) throw Error(to); };

/** Numbers from 0 to 1 that are the same for the same seed (mulberry32). */
const randomFrom = (seed: number) => () => {
  let t = seed += 0x6d2b79f5;
  t = Math.imul(t ^ t >>> 15, t | 1);
  t ^= t + Math.imul(t ^ t >>> 7, t | 61);
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

/** All meshes by themselves, with materials that glTF knows. Their places come with each view. */
async function things(scene: THREE.Scene) {
  const flat = new THREE.Scene(), meshes: { from: THREE.Mesh; copy: number }[] = [], cycles: Record<string, unknown> = {}, known = new Map<THREE.Material, THREE.Material>();
  const plain = (m: THREE.Material) => {
    let to = known.get(m);
    if (!to) {
      to = new THREE.MeshPhysicalMaterial();
      for (const key of Object.keys(to)) if (key in m && !["uuid", "type", "userData", "version", "defines"].includes(key)) (to as any)[key] = (m as any)[key];
      to.name = "m" + known.size;
      if (m.userData.cycles) cycles[to.name] = m.userData.cycles;
      const nodes = ["colorNode", "roughnessNode", "metalnessNode", "normalNode", "positionNode", "emissiveNode"].filter(n => (m as any)[n]);
      if (nodes.length) console.warn(`the path tracer does not know ${nodes.join(", ")} of material "${m.name}": give it a map, or change it in --blender`);
      known.set(m, to);
    }
    return to;
  };
  scene.traverseVisible(o => {
    const mesh = o as THREE.Mesh & Partial<THREE.InstancedMesh> & { isSkinnedMesh?: boolean };
    if (!mesh.isMesh || mesh.userData.neural === false) return;
    if (mesh.isSkinnedMesh || mesh.morphTargetInfluences?.length) throw Error(`"${mesh.name}" bends: bake it, or build it in --blender`);
    for (let i = 0; i < (mesh.isInstancedMesh ? mesh.count! : 1); i++) {
      const one = new THREE.Mesh(mesh.geometry, Array.isArray(mesh.material) ? mesh.material.map(plain) : plain(mesh.material));
      one.name = "t" + meshes.length;
      meshes.push({ from: mesh, copy: mesh.isInstancedMesh ? i : -1 });
      flat.add(one);
    }
  });
  const place = new THREE.Matrix4();
  return {
    glb: await new GLTFExporter().parseAsync(flat, { binary: true }) as ArrayBuffer, cycles,
    places: () => meshes.map(({ from, copy }) => {
      if (copy < 0) return from.matrixWorld.toArray();
      (from as THREE.InstancedMesh).getMatrixAt(copy, place);
      return place.premultiply(from.matrixWorld).toArray();
    }),
  };
}

/** Every light as a path tracer has it. */
function lights(scene: THREE.Scene) {
  const all: unknown[] = [], at = new THREE.Vector3(), to = new THREE.Vector3();
  scene.traverseVisible(o => {
    const l = o as THREE.SpotLight & THREE.RectAreaLight & THREE.HemisphereLight & { [is: string]: unknown };
    if (!l.isLight || l.userData.neural === false) return;
    l.getWorldPosition(at);
    const one: Record<string, unknown> = { type: l.type, color: l.color.toArray(), intensity: l.intensity, matrix: l.matrixWorld.toArray(), size: l.userData.size };
    if (l.target) one.towards = l.target.getWorldPosition(to).sub(at).normalize().toArray();
    if (l.isSpotLight) Object.assign(one, { angle: l.angle, penumbra: l.penumbra });
    if (l.isRectAreaLight) Object.assign(one, { width: l.width, height: l.height });
    if (l.isHemisphereLight) one.ground = l.groundColor.toArray();
    if (l.isLightProbe) throw Error("light probes are not known to the path tracer");
    all.push(one);
  });
  return all;
}

export async function run(lesson: Lesson) {
  const { width, height, views } = await (await fetch("/job")).json() as Job;
  const renderer = new THREE.WebGPURenderer({ requiredLimits: NEURAL_LIMITS });
  renderer.shadowMap.enabled = true;
  await renderer.init();
  const device = (renderer.backend as unknown as { device?: GPUDevice }).device;
  if (!device) throw Error("this Chrome has no WebGPU");
  device.addEventListener("uncapturederror", e => void send("failed", (e as GPUUncapturedErrorEvent).error.message));
  const { scene, camera, view, conditions } = await lesson.load(renderer);
  view(randomFrom(1));
  scene.updateMatrixWorld(true);
  const layout = layoutFor(lesson, conditions?.().length ?? 0), inputs = new NeuralInputs(renderer, layout, width, height);
  await send("layout", JSON.stringify(layout));
  const { glb, cycles, places } = await things(scene);
  await send("scene", glb);
  await send("cycles", JSON.stringify(cycles));
  if (scene.environment) console.warn("the path tracer does not know scene.environment: set up the same picture in --blender");
  const stride = width / 2, size = stride * height / 4 * inputs.channels;
  const memory = (size: number, usage: number) => device.createBuffer({ size, usage });
  const tensor = memory(size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC), read = GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ;
  const numbers = memory(size, read), albedo = memory(width * height * 4, read), plain = memory(width * height * 8, read);
  const give = async (buffer: GPUBuffer, to: string) => { await buffer.mapAsync(GPUMapMode.READ); await send(to, new Uint8Array(buffer.getMappedRange()).slice()); buffer.unmap(); };
  for (const v of views) {
    view(randomFrom(v.seed));
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    inputs.draw(scene, camera);
    inputs.pack(tensor, stride, camera, conditions?.());
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(tensor, 0, numbers, 0, size);
    e.copyTextureToBuffer({ texture: inputs.texture(1) }, { buffer: albedo, bytesPerRow: width * 4 }, [width, height]);
    e.copyTextureToBuffer({ texture: inputs.texture(0) }, { buffer: plain, bytesPerRow: width * 8 }, [width, height]);
    device.queue.submit([e.finish()]);
    await give(numbers, `tensor/${v.set}/${v.id}`);
    await give(albedo, `albedo/${v.set}/${v.id}`);
    if (v.set === "test") await give(plain, `plain/${v.set}/${v.id}`);
    const background = (scene.background as THREE.Color | null)?.isColor ? (scene.background as THREE.Color).toArray() : null;
    await send(`view/${v.set}/${v.id}`, JSON.stringify({ id: v.id, camera: camera.matrixWorld.toArray(), fov: camera.fov, lights: lights(scene), things: places(), background }));
  }
  await send("done", "");
}
