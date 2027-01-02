import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { color, float, normalLocal, positionLocal, vec4 } from "three/tsl";
import { checkHybridOptions, emptyStats, rayTracingOptions } from "../src/hybrid/settings/options.ts";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { executePrepass, RetainedPrepass, rigidReceiver } from "../src/hybrid/view/draws/retained-prepass.ts";
import { surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";

test("retained prepass is optional and only admits rigid opaque geometry", () => {
  assert.equal(rayTracingOptions({ retainedPrepass: false }).retainedPrepass, false);
  assert.throws(() => checkHybridOptions({ retainedPrepass: 1 as unknown as boolean }), /retainedPrepass/);
  const g = new T.BoxGeometry(), m = new T.MeshStandardMaterial();
  const mesh = new T.Mesh(g, m);
  assert.ok(rigidReceiver(mesh, g, m));
  assert.ok(rigidReceiver(new T.InstancedMesh(g, m, 2), g, m));
  assert.ok(!rigidReceiver(new T.SkinnedMesh(g, m), g, m));
  assert.ok(!rigidReceiver(new T.Mesh(g, [m, m]), g, m));
  assert.ok(!rigidReceiver(mesh, g, new T.MeshPhysicalMaterial({ transmission: .8 })));
  m.alphaTest = .4;
  assert.ok(!rigidReceiver(mesh, g, m));
  m.alphaTest = 0;
  m.transparent = true;
  assert.ok(!rigidReceiver(mesh, g, m));
  m.transparent = false;
  mesh.onBeforeRender = () => {};
  assert.ok(!rigidReceiver(mesh, g, m));
});

test("retained prepass admits rigid opaque node materials and rejects displaced, custom-depth or covered ones", () => {
  const g = new T.BoxGeometry();
  const std = new T.MeshStandardNodeMaterial();
  std.colorNode = color(0.6, 0.5, 0.4);
  std.roughnessNode = float(0.85);
  std.normalNode = normalLocal;
  const phys = new T.MeshPhysicalNodeMaterial();
  phys.colorNode = color(0.3, 0.4, 0.5);
  phys.roughnessNode = float(0.4);
  phys.normalNode = normalLocal;
  const basic = new T.MeshBasicNodeMaterial();
  basic.colorNode = color(0.9, 0.9, 0.9);
  const customOut = new T.MeshStandardNodeMaterial();
  customOut.outputNode = vec4(1, 0, 0, 1);
  customOut.fragmentNode = vec4(0, 1, 0, 1);
  customOut.mrtNode = {} as T.MRTNode;
  customOut.contextNode = {} as NonNullable<T.MeshStandardNodeMaterial["contextNode"]>;
  class FogNodeMaterial extends T.MeshPhysicalNodeMaterial {
    override setupFog(builder: T.NodeBuilder, outputNode: T.Node) { return super.setupFog(builder, outputNode); }
  }
  const mesh = new T.Mesh(g, std);
  assert.ok(rigidReceiver(mesh, g, std));
  assert.ok(rigidReceiver(new T.InstancedMesh(g, std, 4), g, std));
  assert.ok(rigidReceiver(new T.Mesh(g, phys), g, phys));
  assert.ok(rigidReceiver(new T.Mesh(g, basic), g, basic));
  assert.ok(rigidReceiver(new T.Mesh(g, customOut), g, customOut));
  assert.ok(rigidReceiver(new T.Mesh(g, new FogNodeMaterial()), g, new FogNodeMaterial()));
  assert.ok(!rigidReceiver(mesh, g, new T.MeshLambertNodeMaterial()));

  const reject = (edit: (m: T.MeshPhysicalNodeMaterial) => void) => {
    const mat = new T.MeshPhysicalNodeMaterial();
    edit(mat);
    assert.ok(!rigidReceiver(new T.Mesh(g, mat), g, mat));
  };
  reject(m => { m.positionNode = positionLocal.add(float(1)); });
  reject(m => { m.vertexNode = vec4(0, 0, 0, 1); });
  reject(m => { m.geometryNode = float(1); });
  reject(m => { m.depthNode = float(0.5); });
  reject(m => { m.receivedShadowPositionNode = positionLocal; });
  reject(m => { m.opacityNode = float(0.5); });
  reject(m => { m.maskNode = float(1).greaterThan(0.5); });
  reject(m => { m.alphaTestNode = float(0.5); });
  reject(m => { m.transmissionNode = float(0.5); });
  reject(m => { m.transparent = true; });
  reject(m => { m.alphaTest = 0.5; });
  reject(m => { m.displacementMap = new T.Texture(); });
  reject(m => { m.stencilWrite = true; });
});

test("retained prepass with NormalMaterials shares plain bundles, refreshes shaded variants and reacts to edits", () => {
  const g = new T.BoxGeometry();
  const matA = new T.MeshStandardNodeMaterial({ roughness: 0.9 });
  matA.colorNode = color(0.7, 0.6, 0.5);
  const matB = new T.MeshPhysicalNodeMaterial({ roughness: 0.85 });
  matB.colorNode = color(0.3, 0.4, 0.5);
  matB.normalNode = normalLocal;
  const matShaded = new T.MeshStandardNodeMaterial({ roughness: 0.25 });
  matShaded.colorNode = color(0.8, 0.7, 0.6);
  matShaded.roughnessNode = float(0.25);
  matShaded.normalNode = normalLocal;

  const meshA = new T.Mesh(g, matA);
  const meshB = new T.Mesh(g, matB);
  const meshShaded = new T.Mesh(g, matShaded);
  for (const m of [meshA, meshB, meshShaded]) m.updateMatrixWorld();

  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const normals = new NormalMaterials();
  const reflectionSurfaces = new Set<T.Material>([matShaded]);
  const layout = surfaceLayout({ guide: true });

  // Track distinct RenderObject identities per (mesh, normal) pair just like r188.
  const objects = new Map<T.Mesh, WeakMap<T.Material, {
    object: T.Mesh;
    geometryVersion: number;
    pipeline: object;
    drawRange: T.BufferGeometry["drawRange"];
    getBindings(): { name: string; bindings: { isNodeUniformsGroup?: boolean }[] }[];
    getVertexBuffers(): T.BufferAttribute[];
    getIndex(): T.BufferAttribute | null;
    getDrawParameters(): { vertexCount: number; instanceCount: number; firstVertex: number };
  }>>();
  const renderBinding = { name: "render", bindings: [{ isNodeUniformsGroup: true }] };
  const objectBindings = new WeakMap<object, { name: string; bindings: { isNodeUniformsGroup?: boolean }[] }>();
  const backendMap = new Map<object, { pipeline?: GPURenderPipeline; group?: GPUBindGroup; buffer?: GPUBuffer }>([
    [renderBinding, { group: {} as GPUBindGroup }],
    [g.attributes.position, { buffer: {} as GPUBuffer }],
    [g.attributes.normal, { buffer: {} as GPUBuffer }],
    [g.index!, { buffer: {} as GPUBuffer }],
  ]);
  const getPrepared = (mesh: T.Mesh, normal: T.Material) => {
    let byMat = objects.get(mesh);
    if (!byMat) objects.set(mesh, byMat = new WeakMap());
    let entry = byMat.get(normal);
    if (!entry) {
      const pipeline = {} as GPURenderPipeline;
      const objBinding = { name: "object", bindings: [{ isNodeUniformsGroup: true }] };
      backendMap.set(pipeline, { pipeline });
      backendMap.set(objBinding, { group: {} as GPUBindGroup });
      objectBindings.set(mesh, objBinding);
      entry = {
        object: mesh,
        geometryVersion: 1,
        pipeline,
        drawRange: g.drawRange,
        getBindings: () => [renderBinding, objBinding],
        getVertexBuffers: () => [g.attributes.position as T.BufferAttribute, g.attributes.normal as T.BufferAttribute],
        getIndex: () => g.index,
        getDrawParameters: () => ({ vertexCount: g.index!.count, instanceCount: 1, firstVertex: 0 }),
      };
      byMat.set(normal, entry);
    }
    return entry;
  };

  let renderCalls = 0, bundleExecs = 0, nodeUpdates = 0, refreshType = 0;
  let activeMeshes: T.Mesh[] = [meshA, meshB];
  const noop = () => {};
  const ctx = {};
  const passState = { currentPass: { executeBundles() { bundleExecs++; } }, currentSets: {} };
  const drawList = () => {
    for (const mesh of activeMeshes) {
      const source = mesh.material as T.Material;
      const normal = normals.get(source, g, false, undefined, false, undefined, mesh);
      if (rigidReceiver(mesh, g, source)) {
        pass.draw(mesh, scene, camera, g, normal, undefined as never, undefined as never, undefined as never);
      } else {
        pass.flush();
        host.renderObject(mesh, scene, camera, g, normal, null, undefined, undefined, undefined);
      }
    }
  };
  const proto = { _renderObjects: drawList };
  const host = Object.assign(Object.create(proto), {
    renderObject: () => { renderCalls++; },
    _currentRenderContext: ctx,
    _currentRenderObjectFunction: drawList,
    _bindings: { updateForRender: noop, updateSharedForRender: noop },
    _nodes: {
      needsRefresh: () => refreshType,
      updateBefore: noop,
      updateForRender: () => { nodeUpdates++; },
      updateAfter: noop,
    },
    _geometries: { updateForRender: noop },
    _objects: { get: (mesh: T.Mesh, normal: T.Material) => getPrepared(mesh, normal) },
    _pipelines: { isReady: () => true },
    backend: {
      draw: noop,
      get: (key: object) => (key === ctx ? passState : backendMap.get(key) ?? {}),
      pipelineUtils: {
        createBundleEncoder: () => ({
          setPipeline: noop, setBindGroup: noop, setVertexBuffer: noop, setIndexBuffer: noop,
          drawIndexed: noop, draw: noop, drawIndexedIndirect: noop,
          finish: () => ({} as GPURenderBundle),
        }),
      },
    },
    info: { update: noop },
  });
  const pass = new RetainedPrepass(host);
  const runFrame = () => {
    const stats = emptyStats();
    normals.begin(layout, { reflectionSurfaces }, true);
    pass.render(drawList as never, stats, () => host._renderObjects());
    normals.end(() => new Set([matA, matB, matShaded]));
    return stats;
  };

  // Two distinct opaque node materials share one plain normal material and one bundle.
  assert.equal(normals.get(matA, g, false), normals.get(matB, g, false));
  runFrame(); // capture
  runFrame(); // admit run
  assert.equal(runFrame().prepassBundleBuilds, 1);
  assert.equal(runFrame().prepassReusedDraws, 2);
  assert.equal(renderCalls, 2);

  // Bumping needsUpdate on a plain node material keeps the shared plain bundle intact.
  matA.needsUpdate = true;
  assert.equal(runFrame().prepassReusedDraws, 2);
  assert.equal(renderCalls, 2);

  // Changing side without needsUpdate selects a different normal material and invalidates meshA.
  matA.side = T.DoubleSide;
  const sideStats = runFrame();
  assert.equal(sideStats.prepassReusedDraws, 0);
  assert.equal(renderCalls, 3);
  matA.side = T.FrontSide;
  runFrame();
  runFrame();
  assert.equal(runFrame().prepassBundleBuilds, 1);
  assert.equal(runFrame().prepassReusedDraws, 2);

  // Negative scale flips winding and invalidates immediately.
  meshB.scale.x = -1;
  meshB.updateMatrixWorld();
  const beforeFlip = renderCalls;
  assert.equal(runFrame().prepassReusedDraws, 0);
  assert.equal(renderCalls, beforeFlip + 1);
  meshB.scale.x = 1;
  meshB.updateMatrixWorld();
  runFrame(); // re-capture meshB with restored winding

  // Attaching positionNode or opacityNode exits the retained path on the next frame.
  matA.positionNode = positionLocal.add(float(0.1));
  const beforePos = renderCalls;
  assert.equal(runFrame().prepassReusedDraws, 0);
  assert.equal(renderCalls, beforePos + 1);
  matA.positionNode = null;
  matA.opacityNode = float(0.5);
  const beforeOp = renderCalls;
  assert.equal(runFrame().prepassReusedDraws, 0);
  assert.equal(renderCalls, beforeOp + 1);
  matA.opacityNode = null;

  // Shaded node material (reflection guide) uses a per-material receiver proxy:
  // reuses its bundle, refreshes uniforms/nodes on each frame, invalidates on needsUpdate
  // (via NormalMaterials bumping normal.version) and on bind-group replacement.
  activeMeshes = [meshShaded];
  refreshType = T.RenderObjectRefreshType.SHARED;
  const shadedNormal = normals.get(matShaded, g, false, undefined, false, undefined, meshShaded);
  assert.notEqual(shadedNormal, normals.get(matA, g, false));
  runFrame(); // capture
  runFrame(); // admit
  assert.equal(runFrame().prepassBundleBuilds, 1);
  const updatesBeforeReuse = nodeUpdates;
  assert.equal(runFrame().prepassReusedDraws, 1);
  assert.ok(nodeUpdates > updatesBeforeReuse, "shaded receiver refreshes node uniforms before bundle replay");

  // Material needsUpdate bumps shadedNormal.version in NormalMaterials -> invalidates bundle.
  const beforeShadedUpdate = renderCalls;
  matShaded.needsUpdate = true;
  assert.equal(runFrame().prepassReusedDraws, 0);
  assert.equal(renderCalls, beforeShadedUpdate + 1);

  // Re-warm shaded bundle, then replace its object bind group (e.g. texture swap) -> invalidates.
  runFrame();
  assert.equal(runFrame().prepassBundleBuilds, 1);
  assert.equal(runFrame().prepassReusedDraws, 1);
  const beforeGroupSwap = renderCalls;
  backendMap.set(objectBindings.get(meshShaded)!, { group: {} as GPUBindGroup });
  assert.equal(runFrame().prepassReusedDraws, 0);
  assert.equal(renderCalls, beforeGroupSwap + 1);

  assert.ok(bundleExecs > 0);
  normals.dispose();
});

test("a native bundle invalidates Three's current bindings before an ordinary draw", () => {
  const bundle = {} as GPURenderBundle;
  const sets = { pipeline: {}, attributes: { 0: {} }, bindingGroups: [{}], index: {} };
  const state = {
    currentPass: { executeBundles(items: GPURenderBundle[]) { assert.deepEqual(items, [bundle]); } } as GPURenderPassEncoder,
    currentSets: sets,
  };
  executePrepass(state, bundle);
  assert.deepEqual(state.currentSets, { attributes: {}, bindingGroups: [], pipeline: null, index: null });
});

function mockPass(list: () => void) {
  const noop = () => {};
  const proto = { _renderObjects: list };
  const host = Object.assign(Object.create(proto), {
    _currentRenderContext: {}, _currentRenderObjectFunction: noop,
    _bindings: { updateForRender: noop, updateSharedForRender: noop },
    _nodes: { needsRefresh: noop, updateBefore: noop, updateForRender: noop, updateAfter: noop },
    _geometries: { updateForRender: noop }, _objects: { get: noop }, _pipelines: { isReady: noop },
    backend: { draw: noop, get: () => ({ currentPass: { executeBundles: noop }, currentSets: {} }),
      pipelineUtils: { createBundleEncoder: noop } },
    info: { update: noop },
  });
  return { host, proto, pass: new RetainedPrepass(host), noop };
}

test("a failed private draw restores the renderer's inherited list method and drops transient state", () => {
  const { host, proto, pass, noop } = mockPass(() => { throw Error("injected draw error"); });
  assert.throws(() => pass.render(noop, emptyStats(), () => {
    assert.notEqual(host._renderObjects, proto._renderObjects);
    host._renderObjects();
  }), /injected draw error/);
  assert.equal(pass.active, false);
  assert.equal(Object.hasOwn(host, "_renderObjects"), false);
  assert.equal(host._renderObjects, proto._renderObjects);

  Object.preventExtensions(host);
  pass.render(noop, emptyStats(), () => assert.equal(host._renderObjects, proto._renderObjects));
});

test("retained prepass suspends nested lists and skips occlusion queries and application bundles", () => {
  const states: boolean[] = [];
  const { host, pass, noop } = mockPass(() => {
    states.push(pass.active);
    if (states.length === 1) {
      host._renderObjects();
      states.push(pass.active);
    }
  });
  Object.defineProperty(host, "_renderObjects", { configurable: true, value: host._renderObjects });
  const before = Object.getOwnPropertyDescriptor(host, "_renderObjects");
  pass.render(noop, emptyStats(), () => {
    host._renderObjects();
    host._currentRenderContext.occlusionQueryCount = 1;
    host._renderObjects();
    host._currentRenderContext.occlusionQueryCount = 0;
    host._currentRenderBundle = {};
    host._renderObjects();
  });
  assert.deepEqual(states, [true, false, true, false, false]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(host, "_renderObjects"), before);
  assert.equal(pass.active, false);
});
