import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { EarlyDraws, SpareTime } from "../src/hybrid/view/draws/early.ts";
import type { Draw } from "../src/three-compat.ts";

// (The types of three.js do not have all of these.)
const { Fn, If, Loop, cameraPosition, context, diffuseColor, float, instanceIndex, mx_noise_float, getCurrentStack, normalLocal, positionLocal, positionWorld, setCurrentStack, texture, uniform, uv, varying, vec3 } = TSL as any;

/** Three as it is, on a device that only listens. */
async function renderer() {
  const anything = (own: object = {}): any => new Proxy(Object.assign(() => anything(), own), {
    get: (t: any, k) => k in t ? t[k] : k === "then" ? undefined : k === Symbol.toPrimitive ? () => 0 : (t[k] = anything()),
  });
  const g = globalThis as any;
  for (const name of ["GPUShaderStage", "GPUBufferUsage", "GPUTextureUsage", "GPUColorWrite", "GPUMapMode"]) g[name] ??= new Proxy({}, { get: () => 1 });
  g.GPURenderBundleEncoder ??= class {};
  g.self ??= g;
  g.requestAnimationFrame ??= () => 0;
  const shaders: string[] = [];
  const device = anything({
    features: new Set(), lost: new Promise(() => {}), limits: new Proxy({}, { get: () => 1 << 20 }), popErrorScope: async () => null,
    createShaderModule({ code }: { code: string }) { shaders.push(code); return anything(); },
  });
  const canvas = { width: 64, height: 64, style: {}, addEventListener() {}, removeEventListener() {}, getContext: () => anything() };
  const three = new T.WebGPURenderer({ canvas, device } as any);
  await three.init();
  three.setRenderTarget(new T.RenderTarget(64, 64));
  return { three, shaders };
}

const wave = (k: number) => Fn(([p]: [any]) => {
  const sum = float(0).toVar();
  Loop(3, ({ i }: { i: any }) => { sum.addAssign(p.x.mul(float(i).add(k)).sin()); });
  If(sum.greaterThan(1), () => { sum.assign(1); }).ElseIf(sum.lessThan(-1), () => { sum.negate().toVar("unread"); });
  return sum;
});

/** Every kind of statement in the body of the shader itself, and not in a function of it. */
class Statements extends T.MeshStandardNodeMaterial {
  k: number;
  called = Fn(([q]: [any]) => q.x.fwidth())(positionWorld);

  constructor(k: number) {
    super();
    this.k = k;
  }

  override customProgramCacheKey() { return `${super.customProgramCacheKey()} ${this.k}`; }

  override setupVariants() {
    const p = positionWorld.mul(this.k), kept = float(0).toVar();
    // Without a layout, so that its statements are of this shader. It assigns something, and nobody uses its value.
    Fn(() => {
      kept.addAssign(p.y.cos());
      return p.y;
    })();
    // An expression that is used twice, and one that nobody uses.
    const twice = p.x.sin().toVar();
    p.z.tan().toVar();
    // Assigned and never read, or only read by an assignment that counts for nothing.
    const lost = p.z.exp().toVar(), only = p.y.exp2().toVar();
    lost.assign(only.mul(2));
    only.addAssign(1);
    // Every turn would call this again, so that Three puts it in front of the two loops.
    Loop(2, () => { Loop(3, () => { kept.addAssign(this.called); }); });
    // It has to be there before the branch that assigns it.
    const early = vec3(p.z.sqrt());
    If(p.x.greaterThan(3), () => { early.assign(2); });
    // Two components change places.
    const pair = p.xy.toVar();
    pair.yx.assign(pair);
    // Only the vertex shader has this one.
    const lifted = varying(positionLocal.mul(this.k).toVar());
    If(twice.greaterThan(kept), () => { pair.x.assign(lifted.x); });
    diffuseColor.rgb.mulAssign(vec3(twice.add(twice), pair).add(lifted).add(early));
  }
}

/** Different in what Three does for them. */
const materials: Record<string, (k: number) => T.Material> = {
  nodes(k) {
    const m = new T.MeshStandardNodeMaterial(), map = texture(new T.DataTexture(new Uint8Array(4), 1, 1), uv());
    return Object.assign(m, {
      colorNode: map.rgb.mul(uniform(new T.Color(k, 1, 1))).mul(mx_noise_float(positionWorld.mul(k)).add(1)),
      roughnessNode: wave(k)(uv()),
      positionNode: positionLocal.add(normalLocal.mul(wave(k)(positionLocal))),
      emissiveNode: vec3(wave(k)(varying(positionLocal.mul(k)))),
    });
  },
  physical: k => new T.MeshPhysicalNodeMaterial({ clearcoat: 1, sheen: 1, iridescence: k, anisotropy: 0.5 }),
  // Two draws, of the back and of the front.
  glass: k => new T.MeshPhysicalMaterial({ transparent: true, side: T.DoubleSide, opacity: 0.5, clearcoat: k, bumpMap: new T.Texture() }),
  instance: k => Object.assign(new T.MeshLambertNodeMaterial(), { colorNode: vec3(float(instanceIndex).mul(k)), contextNode: context({}) }),
  // The statements of a material that writes its own output.
  own: k => Object.assign(new T.NodeMaterial(), { fragmentNode: Fn(() => {
    const seen = positionWorld.sub(cameraPosition).toVar();
    If(seen.x.greaterThan(k), () => { seen.y.assign(seen.x); });
    return seen.normalize();
  })() }),
  statements: k => new Statements(k),
};
const every = () => Object.entries(materials).map(([, make], i) => make(i + 2));

/** One scene, with a clock that goes on by one millisecond whenever it is asked. */
async function stage(t: { mock: { method(o: object, name: string, f: () => number): unknown } }, first?: (add: (material: T.Material) => unknown) => void) {
  const { three, shaders } = await renderer(), scene = new T.Scene(), camera = new T.PerspectiveCamera(), time = new SpareTime();
  const early = new EarlyDraws(time), state = { clock: 0, tick: 1, most: 0, drawn: [] as string[] };
  const sun = new T.DirectionalLight(), lamp = new T.PointLight();
  sun.castShadow = three.shadowMap.enabled = true;
  scene.add(sun, lamp, new T.HemisphereLight());
  camera.position.z = 5;
  t.mock.method(performance, "now", () => state.clock += state.tick);
  const add = (material: T.Material | T.Material[], x = 500) => {
    const mesh = new T.Mesh(new T.BoxGeometry(), material);
    mesh.position.x = x;
    scene.add(mesh);
    return mesh;
  };
  const render = () => {
    const before = shaders.length;
    time.begin();
    early.render(three, scene, camera, ((...args) => three.renderObject(...args)) as Draw, draw => {
      three.setRenderObjectFunction(draw);
      three.render(scene, camera);
      three.setRenderObjectFunction(null);
    });
    return shaders.slice(before);
  };
  const { backend } = three as any, { draw } = backend;
  backend.draw = (item: any, info: unknown) => { if (item.object.isMesh) state.drawn.push(item.object.uuid); return draw.call(backend, item, info); };
  first?.(add);
  render();
  /** Until nothing waits any more. The frames after a long step do nothing. */
  const settle = () => {
    let frames = 0;
    const made: string[] = [];
    for (let idle = 0; idle < 20 && frames < 5000; frames++) {
      made.push(...render());
      idle = time.spent ? 0 : idle + 1;
      state.most = Math.max(state.most, time.spent);
    }
    return { frames, made };
  };
  /** Three by itself, which draws everything and knows nothing of steps. */
  const alone = () => {
    const before = shaders.length;
    scene.traverse(object => { object.frustumCulled = false; });
    three.render(scene, camera);
    return shaders.slice(before);
  };
  return { three, scene, camera, time, state, shaders, add, render, settle, alone };
}
let warm = false;
type Stage = Awaited<ReturnType<typeof stage>>;

/** What Three makes of the same scene by itself. */
async function whole(t: Parameters<typeof stage>[0], fill: (s: Stage) => void): Promise<string[]> {
  // Nodes that a whole page shares have numbers from their first use, and the order in a shader can follow them.
  if (!warm) {
    warm = true;
    await whole(t, s => { for (const m of every()) s.add(m); });
  }
  const s = await stage(t);
  fill(s);
  return s.alone().sort();
}

const fill = (s: Stage) => { for (const m of every()) s.add(m); };
const once = (list: string[]) => [...new Set(list)].sort();

test("the shaders of new objects outside the picture take many frames and are the ones that Three makes", async t => {
  const expected = await whole(t, fill), s = await stage(t);
  fill(s);
  const { frames, made } = s.settle();
  assert.equal(made.length, 13);
  assert.ok(made.join().length > 50_000);
  assert.deepEqual(made.sort(), expected);
  assert.ok(frames > 150, `${frames} frames`);
  assert.equal(new Set(s.state.drawn).size, 6);
});

test("Three is left as it was after every frame, and a builder as it is after a build in one go", async t => {
  const left = async (steps: boolean) => {
    const s = await stage(t), nodes = (s.three as any)._nodes, make = nodes._createNodeBuilder, builders: any[] = [];
    nodes._createNodeBuilder = (...args: unknown[]) => { builders.push(make.apply(nodes, args)); return builders.at(-1); };
    const before = getCurrentStack(), hook = (s.three as any)._handleObjectFunction;
    fill(s);
    for (let i = 0; i < (steps ? 1000 : 1); i++) {
      if (steps) s.render();
      else s.alone();
      assert.equal(getCurrentStack(), before);
      assert.equal((s.three as any)._handleObjectFunction, hook);
    }
    return builders.map(b => [b.activeStacks.length, b.flow, b.buildStage, b.shaderStage, b.updateNodes.length, b.updateBeforeNodes.length]);
  };
  await whole(t, fill);
  const expected = await left(false);
  assert.equal(expected.length, 7);
  assert.deepEqual(await left(true), expected);
});

test("whatever is made in between, they stay the same", async t => {
  const expected = await whole(t, fill), s = await stage(t), made: string[] = [];
  fill(s);
  // In the picture, so each of these is made at once, with the lights and the functions that the others share.
  for (let i = 0; i < 60; i++) {
    const near = s.add(Object.values(materials)[i % 6](20 + i), 0);
    s.render();
    s.scene.remove(near);
  }
  for (const m of every()) s.add(m);
  made.push(...s.shaders, ...s.settle().made);
  for (const code of expected) assert.ok(made.includes(code));
});

test("a frame takes no longer than its time and one step, and draws nothing before the shaders are done", async t => {
  const s = await stage(t), object = s.add(materials.nodes(3));
  let frames = 0, most = 0, objects = 0;
  while (!s.state.drawn.length) {
    assert.deepEqual(s.shaders, []);
    assert.equal(objects, 0);
    s.render();
    most = Math.max(most, s.time.spent);
    objects += s.time.objects;
    assert.ok(++frames < 500);
  }
  assert.ok(frames > 20);
  assert.ok(most <= 5, `${most} ms`);
  assert.deepEqual([objects, s.shaders.length], [1, 2]);
  assert.deepEqual(new Set(s.state.drawn), new Set([object.uuid]));
  assert.deepEqual(s.settle().made, []);
});

test("an edit, a new geometry and a disposed material start again, and nothing old is drawn", async t => {
  const wanted = async (material: () => T.Material) => once(await whole(t, s => { s.add(material()); }));
  const [before, after] = [await wanted(() => materials.nodes(3)), await wanted(() => new T.MeshStandardNodeMaterial({ roughness: 1 }))];
  assert.notDeepEqual(before, after);
  const begin = async () => {
    const s = await stage(t), object = s.add(materials.nodes(3)) as T.Mesh<T.BufferGeometry, any>;
    for (let i = 0; i < 12; i++) s.render();
    assert.deepEqual(s.shaders, []);
    return { s, object };
  };
  {
    const { s, object } = await begin();
    Object.assign(object.material, { colorNode: null, roughnessNode: null, positionNode: null, emissiveNode: null, needsUpdate: true });
    assert.deepEqual(once(s.settle().made), after);
  }
  {
    // The same shader, but the nodes may have been edited in place.
    const { s, object } = await begin(), created: unknown[] = [], nodes = (s.three as any)._nodes, make = nodes._createNodeBuilder;
    nodes._createNodeBuilder = (...args: unknown[]) => { created.push(args); return make.apply(nodes, args); };
    object.material.needsUpdate = true;
    assert.deepEqual(once(s.settle().made), before);
    assert.equal(created.length, 1);
  }
  {
    const { s, object } = await begin();
    object.material.dispose();
    assert.deepEqual(once(s.settle().made), before);
  }
  {
    const { s, object } = await begin();
    object.material = new T.MeshStandardNodeMaterial({ roughness: 1 });
    assert.deepEqual(once(s.settle().made), after);
  }
  {
    const { s, object } = await begin();
    object.geometry.dispose();
    object.geometry = new T.BoxGeometry();
    object.geometry.setAttribute("color", object.geometry.getAttribute("position"));
    assert.equal(s.settle().made.length, 2);
  }
  {
    const { s, object } = await begin();
    s.scene.remove(object);
    assert.deepEqual(s.settle().made, []);
  }
});

test("what is disposed before its shaders are done takes nothing with it", async t => {
  const s = await stage(t), near = s.add(materials.own(3), 0), { backend, _nodes: nodes } = s.three as any;
  s.settle();
  let builders = 0;
  const gone: unknown[] = [], make = nodes._createNodeBuilder, destroy = backend.destroyUniformBuffer;
  nodes._createNodeBuilder = (...args: unknown[]) => { builders++; return make.apply(nodes, args); };
  backend.destroyUniformBuffer = (binding: unknown) => { gone.push(binding); destroy.call(backend, binding); };
  const object = s.add(materials.own(4));
  for (let i = 0; i < 4; i++) s.render();
  // The camera is in a buffer that both use. An edit does not change that.
  (object.material as T.Material).needsUpdate = true;
  s.render();
  assert.equal(builders, 2);
  s.scene.remove(object);
  (object.material as T.Material).dispose();
  assert.deepEqual([builders, gone.length, s.shaders.length], [2, 0, 2]);
  // Those that were drawn leave as always.
  const third = s.add(materials.own(5));
  s.settle();
  (third.material as T.Material).dispose();
  assert.equal(gone.length, 1);
  (near.material as T.Material).dispose();
  assert.equal(gone.length, 3);
});

test("other lights in the middle of it have everything start again", async t => {
  const more = (s: Stage) => s.scene.add(new T.SpotLight(), new T.SpotLight());
  const expected = once(await whole(t, s => { more(s); s.add(materials.physical(3)); }));
  const s = await stage(t);
  s.add(materials.physical(3));
  for (let i = 0; i < 12; i++) s.render();
  more(s);
  assert.deepEqual(once(s.settle().made), expected);
});

test("a transparent material with two sides is done when both are", async t => {
  const watch = async () => {
    const s = await stage(t), { backend } = s.three as any, { draw } = backend, sides: number[] = [];
    backend.draw = (item: any, info: unknown) => { if (item.object.isMesh) sides.push(item.material.side); return draw.call(backend, item, info); };
    return { s, sides };
  };
  {
    // The front can be there already, from another object.
    const { s, sides } = await watch(), front = materials.glass(3);
    front.side = T.FrontSide;
    s.add(front);
    s.settle();
    sides.length = 0;
    s.add(materials.glass(3));
    s.settle();
    assert.deepEqual(sides, [T.BackSide, T.FrontSide]);
  }
  {
    // Each object can have shaders of its own.
    const { s, sides } = await watch(), nodes = (s.three as any)._nodes, make = nodes._createNodeBuilder;
    let builders = 0;
    nodes._createNodeBuilder = (...args: unknown[]) => { builders++; return Object.assign(make.apply(nodes, args), { objectSpecific: true }); };
    s.add(materials.glass(3));
    s.settle();
    assert.equal(builders, 2);
    // The back can go through again until the front is there.
    assert.deepEqual([sides.at(-1), new Set(sides.slice(0, -1))], [T.FrontSide, new Set([T.BackSide])]);
  }
});

test("what is in the picture is drawn in every frame meanwhile", async t => {
  const s = await stage(t), near = [s.add(materials.own(3), 0), s.add(materials.glass(4), 0)].map(mesh => mesh.uuid);
  s.settle();
  s.add(materials.nodes(5));
  for (let i = 0; i < 12; i++) {
    s.state.drawn.length = 0;
    s.render();
    assert.deepEqual(new Set(s.state.drawn), new Set(near));
  }
});

test("an object that comes into the picture goes on where it was, and is drawn in the same frame", async t => {
  const s = await stage(t), object = s.add(materials.nodes(3)), nodes = (s.three as any)._nodes;
  for (let i = 0; i < 12; i++) s.render();
  let builders = 0;
  const make = nodes._createNodeBuilder;
  nodes._createNodeBuilder = (...args: unknown[]) => { builders++; return make.apply(nodes, args); };
  object.position.x = 0;
  assert.equal(s.render().length, 2);
  assert.deepEqual(s.state.drawn, [object.uuid]);
  assert.equal(builders, 0);
  // And is an ordinary one from then on, also when it leaves.
  object.position.x = 500;
  s.state.drawn.length = 0;
  assert.deepEqual(s.settle().made, []);
  assert.deepEqual(s.state.drawn, []);
});

test("an object with several materials goes on with the next one", async t => {
  const several = () => {
    const geometry = new T.BoxGeometry();
    return { geometry, material: [materials.nodes(3), materials.glass(4), materials.own(5)] };
  };
  const put = (s: Stage) => {
    const { geometry, material } = several(), mesh = s.add(material);
    mesh.geometry = geometry;
    geometry.clearGroups();
    for (let i = 0; i < 3; i++) geometry.addGroup(i * 6, 6, i);
  };
  const expected = await whole(t, put), s = await stage(t);
  put(s);
  const { made } = s.settle();
  assert.deepEqual(made.sort(), expected);
  // Only the first of them that is not done takes the time of a frame. (The others ask for the time.)
  assert.ok(s.state.most <= 7, `${s.state.most} ms`);
});

test("the first frame of a scene still makes everything", async t => {
  const s = await stage(t, add => { for (const make of Object.values(materials)) add(make(9)); });
  assert.equal(new Set(s.state.drawn).size, 6);
  assert.deepEqual(s.settle().made, []);
});

test("a shader for one object only, and one that another object has made, are found by the draw", async t => {
  const s = await stage(t), nodes = (s.three as any)._nodes, make = nodes._createNodeBuilder;
  let builders = 0, own = true;
  nodes._createNodeBuilder = (...args: unknown[]) => {
    builders++;
    return Object.assign(make.apply(nodes, args), own ? { objectSpecific: true } : {});
  };
  const material = materials.physical(3), pair = [s.add(material), s.add(material)];
  s.settle();
  assert.equal(builders, 2);
  assert.equal(nodes.nodeBuilderCache.size, 0);
  own = false;
  const shared = materials.own(3);
  pair.push(s.add(shared), s.add(shared));
  s.settle();
  assert.equal(builders, 3);
  // Three counts who uses a shader, and lets go of it after the last one.
  assert.deepEqual([...nodes.nodeBuilderCache.values()].map((state: any) => state.usedTimes), [2]);
  shared.dispose();
  assert.equal(nodes.nodeBuilderCache.size, 0);
  assert.equal(new Set(s.state.drawn).size, 4);
});

test("a material that cannot be built is reported by Three, once, and the rest goes on", async t => {
  const errors: string[] = [];
  t.mock.method(console, "error", ((...args: unknown[]) => { errors.push(args.join(" ")); }) as any);
  // Three leaves the stacks of a failed build behind.
  const depth = () => { let n = 0; for (let stack = getCurrentStack(); stack; stack = stack.parent) n++; return n; };
  const left = async (x: number) => {
    const s = await stage(t), broken = new T.MeshStandardNodeMaterial();
    setCurrentStack(null);
    broken.colorNode = Fn(() => { throw new Error("on purpose"); })();
    s.add(broken, x);
    const fine = s.add(materials.own(3));
    s.settle();
    assert.ok(s.state.drawn.includes(fine.uuid));
    assert.equal(errors.length, 1);
    assert.match(errors.pop()!, /on purpose/);
    const stacks = depth();
    setCurrentStack(null);
    return stacks;
  };
  assert.equal(await left(500), await left(0));
});

test("a shader that only discards ends as Three ends it", async t => {
  class Discards extends T.NodeMaterial {
    override setup(builder: T.NodeBuilder) {
      super.setup(builder);
      (builder as any).flowNodes.fragment.at(-1).outputNode = positionWorld.x.lessThan(1).discard();
    }
  }
  const put = (s: Stage) => { s.add(new Discards()); };
  const expected = await whole(t, put), s = await stage(t);
  put(s);
  assert.deepEqual(s.settle().made.sort(), expected);
});

// `buildSteps` repeats these methods. When they change, look at both.
test("Three builds as it did", () => {
  const { resolve } = createRequire(import.meta.url);
  const body = (file: string, name: string) => {
    const text = readFileSync(resolve(`three/src/nodes/core/${file}.js`), "utf8");
    const found = new RegExp(`\\n(?:\\t${name}\\(.*\\) \\{\\n([^]*?)\\n\\t\\}|const ${name} = ([^]*?);\\n\\n/)`).exec(text)!;
    return createHash("sha256").update((found[1] ?? found[2]).replace(/\/\/.*/g, "").replace(/\s+/g, "")).digest("hex").slice(0, 12);
  };
  const seen = Object.entries({ NodeBuilder: ["build", "flowNode", "flowChildNode"],
    StackNode: ["build", "_analyzeNodes", "_buildNode", "isAssignableExpression", "isDeadNode"] })
    .map(([file, names]) => names.map(name => `${file}.${name} ${body(file, name)}`));
  assert.deepEqual(seen.flat(), [
    "NodeBuilder.build dfb58011a4fd", "NodeBuilder.flowNode 7ec457a0a838", "NodeBuilder.flowChildNode be034a851477",
    "StackNode.build 3f81b66c5c69", "StackNode._analyzeNodes b4c6444e0569", "StackNode._buildNode 3d417b84d9cd",
    "StackNode.isAssignableExpression 659094d06353", "StackNode.isDeadNode c147623ff0cc",
  ]);
  assert.match(readFileSync(createRequire(import.meta.url).resolve("three/src/nodes/core/NodeBuilder.js"), "utf8"), /const _analyzeShaderStages = \[ 'fragment', 'vertex', 'compute' \];/);
});
