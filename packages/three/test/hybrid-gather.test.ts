import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import * as T from "three/webgpu";
import { float, positionLocal, uniform } from "three/tsl";
import { BounceMaterials } from "../src/hybrid-bounce.ts";
import { DeformationPass } from "../src/hybrid-deform.ts";
import { RayEffects } from "../src/hybrid-effects.ts";
import { SceneDraws } from "../src/hybrid-gather.ts";
import { emptyStats } from "../src/hybrid-options.ts";
import { ParticlePass } from "../src/hybrid-particles.ts";
import { NormalMaterials } from "../src/hybrid-prepass.ts";
import { MotionTable } from "../src/hybrid-temporal.ts";
import type { RayScene } from "../src/three-compat.ts";

// Exercise actual collection, material rows and motion history. Only the
// GPU bindings and the final native TLAS slot allocator are stand-ins.
function fixture() {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const device = { limits: { maxSampledTexturesPerShaderStage: 16 } } as GPUDevice;
  const buffers = new WeakMap<object, GPUBuffer>();
  const renderer = {
    getDrawingBufferSize: (v: T.Vector2) => v.set(64, 64),
    getRenderTarget: () => null,
    shadowMap: { transmitted: false },
    _attributes: { update() {} },
    backend: {
      get(a: object) {
        if (!buffers.has(a)) buffers.set(a, {} as GPUBuffer);
        return { buffer: buffers.get(a) };
      },
    },
  } as unknown as T.WebGPURenderer;
  const unused = (): never => {
    throw Error("unexpected GPU allocation");
  };
  const hits = new BounceMaterials(renderer, device, unused);
  const motion = new MotionTable(true);
  const deformations = new DeformationPass(device, renderer, unused, unused);
  const effects = new RayEffects();
  const particles = new ParticlePass();
  const slots = new Map<number, number>();
  const submitted: Parameters<RayScene["add"]>[] = [];
  const retained: number[] = [];
  const ranges: number[][] = [];
  const rays = {
    supportsSections: true,
    begin() {
      submitted.length = retained.length = ranges.length = 0;
    },
    add(...args: Parameters<RayScene["add"]>) {
      submitted.push(args);
      if (!slots.has(args[0])) slots.set(args[0], slots.size);
      return slots.get(args[0])!;
    },
    retain(slot: number) {
      retained.push(slot);
    },
    retainRange(ids: Int32Array, start: number, end: number) {
      const run = ids.subarray(start, end);
      ranges.push([start, end]);
      retained.push(...run);
      return Math.max(...run);
    },
  } as RayScene;
  const draws = new SceneDraws({
    renderer,
    device,
    rays,
    motion,
    deformations,
    shadows: true,
    traceReflections: true,
    maxShadowLights: 3,
    worldEffects: true,
    bounce: true,
    occlusion: true,
  });
  function frame(commit = true) {
    const stats = emptyStats();
    const view = draws.collect(scene, camera, {
      stats,
      hits,
      effects,
      particles,
      lights: [],
      params: new Float32Array(128),
      origins: false,
      vertexMotion: false,
    });
    hits.layout(1 << 20);
    draws.submit(camera, view);
    if (commit) draws.commit();
    assert.equal(stats.instances, submitted.length + retained.length);
    assert.equal(stats.reusedInstances, retained.length);
    return stats;
  }
  return { scene, camera, frame, draws, hits, submitted, retained, ranges, motion, buffers, rays };
}

test("retained scalar draws follow visibility, parents, layers, buffer replacement and failed frames", () => {
  const { scene, camera, frame, draws, submitted, motion, buffers } = fixture();
  const mesh = new T.Mesh(new T.PlaneGeometry(), new T.MeshStandardMaterial());
  const parent = new T.Group();
  parent.add(mesh);
  scene.add(parent);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  parent.position.x = 500; // still an off-screen reflection candidate
  assert.equal(frame().reusedInstances, 0);
  assert.equal(motion.moving, 1);
  assert.equal(frame().reusedInstances, 1);
  assert.equal(motion.moving, 0);
  mesh.layers.set(2);
  assert.equal(frame().instances, 0);
  assert.equal(draws.receives(mesh, mesh.material), false);
  camera.layers.enable(2);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  const p = mesh.geometry.getAttribute("position");
  buffers.delete(p);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(submitted.length, 1);
  assert.equal(frame(false).reusedInstances, 1);
  assert.equal(frame().reusedInstances, 0);
  parent.visible = false;
  assert.equal(frame().instances, 0);
  parent.visible = true;
  assert.equal(frame().reusedInstances, 0);
  mesh.userData.threeRTComposite = true;
  assert.equal(frame().instances, 0);
  delete mesh.userData.threeRTComposite;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  parent.remove(mesh);
  assert.equal(frame().instances, 0);
});

test("continuous motion, a stop and a singular transform recover the right retained slot", () => {
  const { scene, frame, submitted, motion } = fixture();
  const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
  scene.add(mesh);
  frame();
  assert.equal(frame().reusedInstances, 1);
  for (const x of [1, 2, 3, 4]) {
    mesh.position.x = x;
    assert.equal(frame().reusedInstances, 0);
    assert.equal(motion.moving, 1);
    assert.equal(submitted[0][9][12], x);
  }
  assert.equal(frame().instances, 1);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.scale.x = 0;
  assert.equal(frame().instances, 0);
  assert.equal(frame().instances, 0);
  mesh.scale.x = -1;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(submitted[0][9][0], -1);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.geometry.getAttribute("position").needsUpdate = true;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.geometry.index!.setUsage(T.DynamicDrawUsage);
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 0);
});

test("a partial draw keeps its section packet until its range or coverage changes", () => {
  const { scene, frame, submitted } = fixture();
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), new T.MeshBasicMaterial(), 3);
  scene.add(mesh);
  mesh.geometry.setDrawRange(0, 6);
  assert.equal(frame().reusedInstances, 0);
  const first = submitted[0][10]!;
  assert.deepEqual([...first], [0, 6, 0]);
  assert.equal(frame().reusedInstances, 3);
  mesh.instanceMatrix.array[12] = 4;
  assert.equal(frame().reusedInstances, 2);
  assert.equal(submitted[0][10], first);
  mesh.geometry.drawRange.start = 3;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [3, 6, 0]);
  assert.deepEqual([...first], [0, 6, 0]);
  assert.equal(frame().reusedInstances, 3);
  mesh.material.alphaHash = true;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [3, 6, 1]);
  assert.equal(frame().reusedInstances, 3);
  mesh.geometry.setDrawRange(0, 0);
  assert.equal(frame().instances, 0);
});

test("retained runs split at edits and singular transforms, then recover across reordering", () => {
  const { scene, frame, submitted, ranges, motion, rays } = fixture();
  const parent = new T.Mesh(new T.PlaneGeometry(), new T.MeshBasicMaterial());
  const mesh = new T.InstancedMesh(new T.PlaneGeometry(), new T.MeshStandardMaterial(), 64);
  mesh.setColorAt(0, new T.Color(0xffffff));
  scene.add(parent, mesh);
  frame();
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, [[0, 64]]);
  mesh.instanceMatrix.array[16 * 8 + 12] = 1;
  mesh.instanceColor!.array[3 * 16] = 0.5;
  mesh.setMatrixAt(32, new T.Matrix4().makeScale(0, 0, 0));
  const result = frame();
  assert.equal(result.instances, 64);
  assert.equal(result.reusedInstances, 62);
  assert.equal(submitted.length, 2);
  assert.equal(motion.moving, 1);
  assert.deepEqual(ranges, [[0, 8], [9, 16], [17, 32], [33, 64]]);
  assert.equal(frame().reusedInstances, 64);
  assert.equal(motion.moving, 0);
  assert.deepEqual(ranges, [[0, 32], [33, 64]]);
  scene.children.reverse();
  mesh.setMatrixAt(32, new T.Matrix4());
  assert.equal(frame().reusedInstances, 64);
  assert.equal(motion.moving, 0);
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, [[0, 64]]);
  mesh.material.color.g = 0.25;
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, []);
  assert.equal(frame(false).reusedInstances, 65);
  assert.equal(frame().reusedInstances, 0);
  rays.retainRange = undefined;
  assert.equal(frame().reusedInstances, 65);
  assert.deepEqual(ranges, []);
});

test("group changes invalidate the slot and each material retains its own history", () => {
  const { scene, frame, draws, submitted } = fixture();
  const g = new T.PlaneGeometry();
  g.addGroup(0, 3, 0);
  g.addGroup(3, 3, 1);
  const a = new T.MeshStandardMaterial();
  const b = a.clone();
  const mesh = new T.Mesh(g, [a, b]);
  scene.add(mesh);
  assert.equal(frame().materialGroups, 2);
  assert.equal(frame().reusedInstances, 1);
  b.visible = false;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([...submitted[0][10]!], [0, 3, 0]);
  assert.equal(draws.receives(mesh, b), false);
  b.visible = true;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  mesh.material[1] = a.clone();
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  g.groups[1].materialIndex = 0;
  assert.equal(frame().reusedInstances, 0);
  assert.equal(frame().reusedInstances, 1);
  g.groups[0].start = 3;
  assert.equal(frame().reusedInstances, 0);
});

function vertexFixture(t: TestContext) {
  const usage = Object.getOwnPropertyDescriptor(globalThis, "GPUBufferUsage");
  if (!usage)
    Object.defineProperty(globalThis, "GPUBufferUsage", {
      value: { STORAGE: 1, COPY_DST: 2, UNIFORM: 4 },
      configurable: true,
    });
  const shaders: string[] = [];
  const uniforms = new Set<GPUBuffer>();
  const uploads: GPUBuffer[] = [];
  const state = { interrupt: false };
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 20, maxBufferSize: 1 << 20 },
    queue: {
      writeBuffer(buffer: GPUBuffer) {
        if (!uniforms.has(buffer)) return;
        if (state.interrupt) throw Error("interrupted upload");
        uploads.push(buffer);
      },
      submit() {},
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      finish: () => ({}),
    }),
    createBuffer: ({ size, usage }: GPUBufferDescriptor) => {
      const buffer = { size, destroy() { uniforms.delete(buffer); } } as GPUBuffer;
      if (usage & GPUBufferUsage.UNIFORM) uniforms.add(buffer);
      return buffer;
    },
    createBindGroup: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createShaderModule: ({ code }: GPUShaderModuleDescriptor) => {
      shaders.push(code);
      return {};
    },
  } as unknown as GPUDevice;
  const pass = new DeformationPass(
    device,
    {} as T.WebGPURenderer,
    () => ({}) as GPUBuffer,
    () => {
      throw Error("no texture expected");
    }
  );
  t.after(() => {
    pass.dispose();
    if (!usage) Reflect.deleteProperty(globalThis, "GPUBufferUsage");
  });
  return { pass, shaders, uniforms, uploads, state };
}

test("vertex bindings refresh per view, retain object callbacks and rebind named inputs", t => {
  const { pass, shaders, uniforms, uploads, state } = vertexFixture(t);
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  const make = () => {
    const g = new T.PlaneGeometry();
    g.setAttribute("offset", g.getAttribute("normal").clone());
    return new T.Mesh(g, material);
  };
  const a = make(),
    b = make();
  const calls: unknown[] = [];
  type Vertex = Parameters<DeformationPass["add"]>[3];
  const vertex: Vertex = {
    name: "place",
    code: "return vert.p;",
    inputs: { uv: false, normal: false, restPosition: false, restNormal: false, time: false, samplerMask: 0 },
    helpers: "",
    perObject: false,
    attributes: [
      { name: "offset", size: 3, instanced: false },
      { name: "uv", size: 2, instanced: false },
    ],
    params(frame) {
      calls.push(frame.object);
      return new Array(32).fill(frame.time);
    },
  };
  const frame = (v: Vertex, t: number, stride = 16) => {
    calls.length = uploads.length = 0;
    pass.begin(scene, camera, t);
    const first = pass.add(a, a.geometry, material, v)!;
    const second = pass.add(b, b.geometry, material, v)!;
    pass.end();
    pass.dispatch();
    assert.deepEqual([first.stride, second.stride], [stride, stride]);
    return [first.revision, second.revision];
  };
  assert.deepEqual(frame(vertex, 1), [1, 1]);
  assert.deepEqual(calls, [a]);
  assert.equal(uniforms.size, 3); // One shared input block and two sets of draw dimensions.
  assert.equal(uploads.length, 3);
  assert.deepEqual(frame(vertex, 1), [1, 1]);
  assert.deepEqual(calls, [a]);
  assert.equal(uploads.length, 0);
  state.interrupt = true;
  assert.throws(() => frame(vertex, 2), /interrupted upload/);
  state.interrupt = false;
  assert.deepEqual(frame(vertex, 2), [2, 2]);
  assert.equal(uploads.length, 1);
  const shared = uploads[0];
  a.geometry.setAttribute("offset", a.geometry.getAttribute("offset").clone());
  assert.deepEqual(frame(vertex, 2), [3, 2]);
  assert.equal(uploads.length, 0);
  const local = { ...vertex, perObject: true };
  frame(local, 2);
  assert.deepEqual(calls, [a, b]);
  assert.ok(!uniforms.has(shared));
  frame(local, 3);
  assert.deepEqual(calls, [a, b]);
  assert.equal(new Set(uploads).size, 2);
  // Shrink the same program in place, then remove all its named inputs.
  vertex.attributes!.pop();
  frame(vertex, 2, 12);
  assert.match(shaders.at(-1)!, /extra: array<vec4f,1>/);
  delete vertex.attributes;
  frame(vertex, 2, 8);
  assert.doesNotMatch(shaders.at(-1)!, /extra: array/);
  pass.begin(scene, camera, 4);
  pass.end();
  assert.equal(uniforms.size, 0);
});

test("growing placement buffers retains the material view and distinguishes explicit transforms", t => {
  const { pass } = vertexFixture(t);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const material = new T.MeshStandardNodeMaterial();
  material.positionNode = positionLocal;
  const geometry = new T.PlaneGeometry();
  const bare = new T.Mesh(geometry, material);
  const placed = new T.InstancedMesh(geometry, material, 4);
  const vertex: Parameters<DeformationPass["add"]>[3] = {
    name: "instanceIndex",
    code: "return vert.p;",
    inputs: { uv: false, normal: false, restPosition: false, restNormal: false, time: false, samplerMask: 0 },
    helpers: "",
    perObject: false,
    params: () => new Array(32).fill(0),
  };
  const draw = (count: number) => {
    bare.count = placed.count = count;
    pass.begin(scene, camera, 0);
    const a = pass.add(bare, geometry, material, vertex)!;
    const b = pass.add(placed, geometry, material, vertex)!;
    pass.end();
    pass.dispatch();
    assert.equal(a.instances!.buffer, undefined);
    assert.ok(b.instances!.buffer);
    assert.notEqual(a.program, b.program);
    return { output: a.output, view: pass.material(bare, material, material) };
  };
  const first = draw(2);
  let disposed = 0;
  first.view.addEventListener("dispose", () => disposed++);
  const grown = draw(4);
  assert.notEqual(grown.output, first.output);
  assert.equal(grown.view, first.view);
  assert.equal(disposed, 0);
  pass.begin(scene, camera, 0);
  pass.end();
  assert.equal(disposed, 1);
});

test("single meshes reuse unchanged hit rows via retain() and rewrite on surface edits", () => {
  const { scene, frame, hits } = fixture();
  const material = new T.MeshStandardMaterial({ color: 0x336699, roughness: 0.4 });
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  scene.add(mesh);
  let adds = 0, retains = 0;
  const origAdd = hits.add.bind(hits);
  const origRetain = hits.retain.bind(hits);
  hits.add = (...args) => { adds++; return origAdd(...args); };
  hits.retain = slot => { retains++; return origRetain(slot); };

  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
  adds = retains = 0;
  // Unversioned material property change must invalidate sameSurface and write the hit row.
  material.roughness = 0.8;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
  adds = retains = 0;
  // Moving the mesh must not retain its row.
  mesh.position.x = 2;
  assert.equal(frame().reusedInstances, 0);
  assert.deepEqual([adds, retains], [1, 0]);
  adds = retains = 0;
  assert.equal(frame().reusedInstances, 1);
  assert.deepEqual([adds, retains], [0, 1]);
});

test("BounceMaterials.shaderKey is deterministic across instances and tracks coverage slot changes", () => {
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const device = { limits: { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 } } as GPUDevice;
  const renderer = {
    getRenderTarget: () => null,
    shadowMap: { transmitted: false },
  } as unknown as T.WebGPURenderer;
  const unused = (): never => { throw Error("unexpected GPU allocation"); };
  const make = (visibilityOnly = false, prev?: BounceMaterials) =>
    new BounceMaterials(renderer, device, unused, "hardware", false, visibilityOnly, prev);

  const g = new T.PlaneGeometry();
  const a = new T.MeshStandardNodeMaterial({ alphaTest: 0.5 });
  a.opacityNode = uniform(0.8);
  const b = new T.MeshStandardNodeMaterial({ alphaTest: 0.5 });
  b.opacityNode = float(0.6).mul(uniform(0.5));
  const meshA = new T.Mesh(g, a);
  const meshB = new T.Mesh(g, b);

  const run = (hits: BounceMaterials, list: T.Mesh[], candidates: boolean) => {
    const params = new Float32Array(128);
    hits.begin(scene, camera, params, 0);
    hits.candidates = candidates;
    for (const m of list) hits.reserve(m.material as T.Material, g, m);
    hits.layout(1 << 20);
    hits.assemble(false, 1, 1);
    return hits.shaderKey;
  };

  const main = make();
  const preview = make(false, main);
  const keyPreview = run(preview, [meshA, meshB], true);
  const keyMain = run(main, [meshA, meshB], true);
  assert.ok(keyMain.length > 0 && keyMain.length < 512);
  assert.equal(keyPreview, keyMain);

  // Leaving the view preserves the resident switch and keeps shaderKey stable.
  assert.equal(run(main, [meshB], true), keyMain);

  // Changing meshA from masked to opaque changes candidateSurface and must change shaderKey.
  a.alphaTest = 0;
  a.needsUpdate = true;
  const keyChanged = run(main, [meshA, meshB], true);
  assert.notEqual(keyChanged, keyMain);

  // Switching meshA back to masked produces the exact original deterministic key.
  a.alphaTest = 0.5;
  a.needsUpdate = true;
  assert.equal(run(main, [meshA, meshB], true), keyMain);

  // Reflection mode and reflection counters must produce distinct shaderKeys.
  const screenFirst = new BounceMaterials(renderer, device, unused, "screen-first", false, false);
  const counted = new BounceMaterials(renderer, device, unused, "hardware", true, false);
  const keyScreenFirst = run(screenFirst, [meshA, meshB], true);
  const keyCounted = run(counted, [meshA, meshB], true);
  assert.notEqual(keyScreenFirst, keyMain);
  assert.notEqual(keyCounted, keyMain);
  assert.notEqual(keyScreenFirst, keyCounted);

  // Visibility-only without candidates clears shaderKey to empty string.
  const vis = make(true);
  assert.equal(run(vis, [], false), "");
  main.dispose();
  preview.dispose();
  screenFirst.dispose();
  counted.dispose();
  vis.dispose();
});

test("NormalMaterials per-frame cache reuses synced receiver within a frame and refreshes next frame", () => {
  const map = new T.Texture();
  const m = new T.MeshStandardMaterial({ roughness: 0.3, normalMap: map });
  const g = new T.PlaneGeometry();
  const normals = new NormalMaterials();
  normals.begin(false, false, new Set([m]), true);
  const first = normals.get(m, g, false) as T.MeshStandardNodeMaterial;
  assert.equal(first.roughness, 0.3);
  assert.equal(first.normalMap, map);
  // Same frame with cachePerFrame=true reuses synced proxy immediately.
  assert.equal(normals.get(m, g, false), first);
  normals.end();
  // Next frame picks up unversioned edits.
  m.roughness = 0.7;
  normals.begin(false, false, new Set([m]), true);
  const second = normals.get(m, g, false) as T.MeshStandardNodeMaterial;
  assert.equal(second, first);
  assert.equal(second.roughness, 0.7);
  normals.end();
  normals.dispose();
  map.dispose();
  m.dispose();
  g.dispose();
});
