// three.js node materials (TSL) on the path tracer: a material's slots compiled into a ThreeRT material function
// (docs/MATERIAL_FUNCTIONS.md), by three.js's own WGSL node builder.
//
//   import { ThreeRTRenderer } from "@threert/three/tsl";   // in place of three.js's WebGPURenderer
//   const renderer = new ThreeRTRenderer();
//
// three.js has its node materials and their renderer in `three/webgpu`, apart from `three`; this entry is the same
// split. The renderer of `@threert/three` is the same class without the compiler (it can be given one:
// `new ThreeRTRenderer({ nodeMaterials: compileNodeMaterial })`), so an application of standard materials does not
// load three.js's node system (433 KiB of 785, minified, in a one-box scene).
//
// A rasterizer runs a material's nodes in a vertex and a fragment shader and lights the result itself. The path
// tracer asks a surface for its properties at a ray's hit and does the lighting. So what is compiled is the part of
// a node material that says what the surface is (colorNode, opacityNode, roughnessNode, metalnessNode, emissiveNode,
// normalNode), as the body of `fn mf_<name>(i: MatIn, m: Material, base: MatOut) -> MatOut`; and the part that says
// where the mesh's vertices are (positionNode), as a vertex function of the engine's skinning pass. A material that says
// what colour it shows instead (an unlit type such as MeshBasicNodeMaterial, or any material with an outputNode or a
// fragmentNode) is the engine's unlit material with that colour: shown to the camera and in mirrors, lit by nothing,
// lighting nothing.
//   - what a rasterizer interpolates from the vertices is read at the hit (three.js's `overrideNodes`, `inlineVaryings`
//     and `getAttribute` context: the way its meshlet pipeline example evaluates a material on a surface it
//     reconstructs);
//   - a uniform is one of the function's 32 parameter floats (`m.mp`), a texture one of its 8 slots (`msample`);
//   - a function written in WGSL (`wgslFn`) and the functions three.js generates (MaterialX noise) are its helpers;
//   - a slot that needs what a hit does not have (screen space, a vertex attribute the engine does not carry) is not
//     compiled: the standard material shows there, and `dropped` says what it needed. What stands in for it under
//     the path tracer is the material's to say: `rayTraced(raster, traced)` (`@threert/three/nodes`) is its second
//     node here (the builder's `isRayTraced`), and the first, which is never built, in a rasterizer.
// This module is the only one of the package that loads three.js's WebGPU build.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { ThreeRTRenderer as PathRenderer } from "./renderer.ts";
import type { CompiledNodeMaterial, NodeMaterialContext, NodeMaterialFrame, ThreeRTRendererParameters } from "./types.ts";

// three.js types neither the builder's internals nor every node: they are used as it uses them itself.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Node = any;
const T = TSL as unknown as Record<string, any>;
const Builder = (THREE as unknown as { WGSLNodeBuilder: new (object: unknown, renderer: unknown) => any }).WGSLNodeBuilder;
const BaseBuilder = Object.getPrototypeOf(Builder.prototype) as { getUniformFromNode(node: Node, type: string, shaderStage: string, name: string | null): any };

/** The surface slots of a node material, the type each is built as, and what it writes of `MatOut`. */
const SLOTS: [slot: string, type: string, write: (value: string) => string][] = [
  ["colorNode", "vec4", (v) => `o.base = (${v}).rgb;\n    o.opacity = (${v}).a;`],
  // three.js: the colour's alpha times the opacity.
  ["opacityNode", "float", (v) => `o.opacity = o.opacity * (${v});`],
  ["roughnessNode", "float", (v) => `o.roughness = ${v};`],
  ["metalnessNode", "float", (v) => `o.metallic = ${v};`],
  // The unit of emission is the engine's: what it made of the material's own emissive colour, which the renderer
  // sends as 1 for a material whose emission is a node.
  ["emissiveNode", "vec3", (v) => `o.emissive = (${v}) * base.emissive;`],
  ["normalNode", "vec3", (v) => `o.normal = normalize(${v});`],
];
/** Slots a material function has nothing for. */
const NO_SLOT = ["vertexNode", "lightsNode", "envNode", "aoNode", "backdropNode", "maskNode", "geometryNode", "depthNode"];
/** The slots that say the colour a material shows, whatever lights it: the first that is set is the material's. */
const FINAL = ["fragmentNode", "outputNode"];
/**
 * What a material that shows its colour writes: the colour as emission, in the unit the engine gives an unlit
 * material's own colour (which the renderer sends as 1) and only where it shows one (the camera's ray, a mirror's),
 * and nothing for light to fall on.
 */
const shows = (v: string) => `o.emissive = (${v}).rgb * base.emissive;\n    o.base = vec3<f32>(0.0);\n    o.metallic = 0.0;\n    o.specular = 0.0;`;
/**
 * The vertex attributes a hit carries (`hit` is the function's `i`). The engine keeps a mesh's uv with v down (it
 * turns three.js's over when it takes the mesh in, and a texture with it): three.js's own is 1 - v of it.
 */
const ATTRIBUTES: Record<string, [code: string, type: string]> = {
  uv: ["vec2<f32>(hit.uv.x, 1.0 - hit.uv.y)", "vec2"],
  // The mesh's own position and normal: the hit's, taken back to the object's space by the object's matrix (the
  // kernel's `object_local_...`; a scene with a function that calls them keeps each object's matrix).
  position: ["object_local_position(hit)", "vec3"],
  normal: ["object_local_normal(hit)", "vec3"],
  // The geometry's vertex colours (the kernel's `vertex_color`; the renderer has the mesh carry them).
  color: ["vertex_color(hit)", "vec3"],
};
/** three.js's texture coordinate -> the engine's, for a lookup (a helper of the function that samples a texture). */
const TO_ENGINE_UV = "fn engine_uv ( uv : vec2<f32> ) -> vec2<f32> { return vec2<f32>( uv.x, 1.0 - uv.y ); }\n";

/** three.js's standard surface inputs -> what the path tracer knows at a hit. */
function hitInputs(builder: any): [Node, () => Node][] {
  const e = (code: string, type: string) => () => T.expression(code, type);
  const list: [string, () => Node][] = [
    ["positionWorld", e("hit.wp", "vec3")],
    ["normalWorld", e("hit.n", "vec3")],
    ["normalWorldGeometry", e("hit.ng", "vec3")],
    // There is no one view space for a ray that has bounced. Directions are given in the world's axes, which keeps
    // every product of two of them (a Fresnel term, a matcap's coordinates) what it was; what reads one axis of view
    // space (depth as positionView.z) is not this.
    ["normalView", e("hit.n", "vec3")],
    ["normalViewGeometry", e("hit.ng", "vec3")],
    ["positionViewDirection", e("hit.view", "vec3")],
    ["positionWorldDirection", e("(-hit.view)", "vec3")],
    ["positionView", () => {
      builder.approx("positionView has the world's axes (its direction is right, its z is not depth)");
      return T.expression("hit.wp", "vec3").sub(T.cameraPosition);
    }],
    ["tangentWorld", e("hit.t", "vec3")],
    ["bitangentWorld", e("hit.b", "vec3")],
    ["tangentView", e("hit.t", "vec3")],
    ["bitangentView", e("hit.b", "vec3")],
    ["time", e("hit.time", "float")],
    // Which copy of an instanced mesh the hit is on is the engine's to say (three.js would carry it from the vertices).
    ["instanceIndex", e("object_copy_index(hit)", "uint")],
    ...["vertexIndex", "drawIndex"].map((name): [string, () => Node] => [name, () => { builder.missing(`${name} (a rasterizer's count)`); return T.expression("0u", "uint"); }]),
    // The colour after lighting is the path tracer's to make: a final colour that is made from it cannot be compiled.
    ["output", () => { builder.missing("the lit colour (output)"); return T.expression("vec4<f32>(0.0)", "vec4"); }],
    // What three.js keeps for each object: the object's matrix is the engine's own (`object_matrix`), its position
    // the object's pivot, its scale the lengths of the matrix's columns.
    ["modelWorldMatrix", e("object_matrix(hit)", "mat4")],
    ["modelPosition", e("hit.op", "vec3")],
    ["modelScale", e("vec3<f32>(length(object_matrix(hit)[0].xyz), length(object_matrix(hit)[1].xyz), length(object_matrix(hit)[2].xyz))", "vec3")],
    ["modelWorldMatrixInverse", e("object_matrix_inverse(hit)", "mat4")],
    // (three.js's takes a normal to view space, which here has the world's axes.)
    ["modelNormalMatrix", e("object_normal_matrix(hit)", "mat3")],
    // The others are made with the camera's matrix.
    ["modelViewMatrix", () => { builder.missing("modelViewMatrix (a matrix made with the camera's)"); return T.expression("mat4x4<f32>()", "mat4"); }],
    ...["modelDirection", "modelViewPosition"].map((name): [string, () => Node] => [name, () => { builder.missing(`${name} (a value of each object)`); return T.expression("vec3<f32>(0.0)", "vec3"); }]),
  ];
  return list.filter(([name]) => T[name] !== undefined && T[name] !== null).map(([name, f]) => [T[name], f]);
}

interface Param { uniform: any; slot: number; at: number; width: number; columns?: number }

/** The vertex attributes a vertex function is given (`vert` is the function's `i`: skin.wgsl `VertIn`). */
const VERTEX_ATTRIBUTES: Record<string, [code: string, type: string]> = {
  position: ["vert.p", "vec3"],
  normal: ["vert.n", "vec3"],
  uv: ["vec2<f32>(vert.uv.x, 1.0 - vert.uv.y)", "vec2"],
};

/**
 * three.js's inputs -> what a vertex function knows: the corner in the mesh's own space, and the clock. The mesh's
 * place in the world is not the function's (it moves the mesh before the mesh is placed).
 */
function vertexInputs(builder: any): [Node, () => Node][] {
  const world = (name: string, type: string, zero: string): [string, () => Node] => [name, () => { builder.missing(`${name} (a vertex function is given the mesh's own space, not its place in the world)`); return T.expression(zero, type); }];
  const list: [string, () => Node][] = [
    ["time", () => T.expression("vert.time", "float")],
    // (A vertex function moves a mesh that is not instanced.)
    ...["instanceIndex", "vertexIndex", "drawIndex"].map((name): [string, () => Node] => [name, () => { builder.missing(name === "instanceIndex" ? "the instance's index" : `${name} (a rasterizer's count)`); return T.expression("0u", "uint"); }]),
    ...["positionWorld", "normalWorld", "normalWorldGeometry", "normalView", "normalViewGeometry", "positionView", "positionViewDirection", "positionWorldDirection", "tangentWorld", "bitangentWorld", "tangentView", "bitangentView", "modelPosition", "modelScale", "modelDirection", "modelViewPosition"].map((name) => world(name, "vec3", "vec3<f32>(0.0)")),
    ...["modelWorldMatrix", "modelWorldMatrixInverse", "modelViewMatrix"].map((name) => world(name, "mat4", "mat4x4<f32>()")),
    world("modelNormalMatrix", "mat3", "mat3x3<f32>()"),
  ];
  return list.filter(([name]) => T[name] !== undefined && T[name] !== null).map(([name, f]) => [T[name], f]);
}

/**
 * The WGSL that reads a value of `type` from the floats it is kept in (`f`). An integer of 32 bits is two floats, its
 * halves of 16 bits: one float keeps 24 of its 32.
 */
function fromFloats(type: string, f: string): string {
  if (type === "uint") return `(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "int") return `bitcast<i32>(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "bool") return `((${f}) != 0.0)`;
  return f;
}

/** Two objects no scene has, placed differently: what a node makes of each tells whether its value is an object's. */
const PROBES: [THREE.Object3D, THREE.Object3D] = [new THREE.Object3D(), new THREE.Object3D()];
PROBES[1].position.set(1, 2, 3);
PROBES[1].rotation.set(0.4, 0.5, 0.6);
PROBES[1].scale.set(2, 3, 4);
PROBES[1].updateMatrixWorld(true);
const perObject = new WeakMap<object, boolean>();
/**
 * Whether a node three.js updates has a value of each object. three.js updates such a node as it draws each object
 * (`updateType` "object"), and so it does some whose value is not the object's (a texture's matrix). Told by what the
 * node does with two objects: a reference that follows the object (`userData`, `reference` without an object of its
 * own) follows each, and a uniform whose update is given the object (`onObjectUpdate`) has another value for each.
 * One that asks of an object what these two have not is taken to be an object's.
 */
function ofEachObject(n: Node, builder: any): boolean {
  let v = perObject.get(n);
  if (v === undefined) {
    v = false;
    if (n.updateType === "object") {
      const frame = (object: THREE.Object3D) => ({ object, material: builder.material ?? null, camera: builder.camera ?? null, scene: builder.scene ?? null, renderer: builder.renderer ?? null, time: 0 });
      const now = () => {
        const x = n.value;
        return x !== null && typeof x === "object" ? (typeof x.toArray === "function" ? x.toArray().join(",") : JSON.stringify(x)) : String(x);
      };
      try {
        if (n.updateReference(frame(PROBES[0])) !== n.updateReference(frame(PROBES[1]))) v = true;
        else if (n.isUniformNode === true && typeof n.update === "function") {
          n.update(frame(PROBES[0]));
          const first = now();
          n.update(frame(PROBES[1]));
          v = now() !== first;
        }
      } catch {
        v = true;
      }
    }
    perObject.set(n, v);
  }
  return v;
}

class HitBuilder extends Builder {
  /**
   * What is built is evaluated at the hits of rays, not by a rasterizer: what a node reads to say which of two
   * things it is here (`rayTraced` of `@threert/three/nodes`, or a function of an application's own).
   */
  readonly isRayTraced = true;
  /** The parameters' array as the function names it: a material function's material's, a vertex function's own. */
  mp = "m.mp";
  /** A vertex function's builder: it has no textures. */
  vertex = false;
  hit: { params: Param[]; slots: number[]; textures: THREE.Texture[]; missing: string[]; approximations: string[]; samples: boolean; colors: boolean; updates: Set<Node> } = { params: [], slots: [], textures: [], missing: [], approximations: [], samples: false, colors: false, updates: new Set() };

  /** The nodes three.js updates as a frame, a render or an object begins, as the slots built have them. */
  addNode(node: Node): void {
    super.addNode(node);
    if (typeof node.updateType === "string" && node.updateType !== "none") this.hit.updates.add(node);
  }
  /** What the builder has taken for the slots built so far: given back when a slot is dropped. */
  keep(): () => void {
    const h = this.hit;
    const kept = { params: h.params.length, slots: [...h.slots], textures: h.textures.length, updates: new Set(h.updates) };
    return () => {
      h.params.length = kept.params;
      h.slots = kept.slots;
      h.textures.length = kept.textures;
      h.updates = kept.updates;
    };
  }

  /** What the slot being compiled needs and a hit does not have: the slot is dropped. */
  missing(text: string): void { if (!this.hit.missing.includes(text)) this.hit.missing.push(text); }
  /** What is carried over as something close. */
  approx(text: string): void { if (!this.hit.approximations.includes(text)) this.hit.approximations.push(text); }

  // -- uniforms: the function's parameter floats (8 vec4; a matrix takes a vec4 a column)
  getUniformFromNode(node: Node, type: string, shaderStage: string, name: string | null = null): any { return BaseBuilder.getUniformFromNode.call(this, node, type, shaderStage, name); }
  getPropertyName(node: Node, shaderStage: string = this.shaderStage): string {
    if (node.isNodeUniform === true && !/texture/i.test(node.type)) return this.param(node);
    return super.getPropertyName(node, shaderStage);
  }
  param(uniform: any): string {
    let p = this.hit.params.find((q) => q.uniform === uniform);
    if (!p) {
      // A value of each object (three.js updates it as it draws each): a material's parameters are the material's,
      // one set for every object it is on.
      let owner: Node = null;
      for (const n of this.hit.updates) if (n === uniform.node || n.node === uniform.node) { owner = n; break; }
      if (owner !== null && ofEachObject(owner, this)) {
        this.missing("a value of each object (userData, a uniform updated for each object): a material's parameters are the material's");
        return this.generateConst(uniform.type);
      }
      const columns = ({ mat3: 3, mat4: 4 } as Record<string, number>)[uniform.type];
      // (An integer is two floats, its halves of 16 bits: a float keeps 24 of its 32.)
      const width = columns ? 4 : ({ float: 1, int: 2, uint: 2, bool: 1, vec2: 2, vec3: 3, color: 3, vec4: 4 } as Record<string, number>)[uniform.type];
      if (width === undefined) { this.missing(`a uniform of type ${uniform.type}`); return this.generateConst(uniform.type); }
      let slot = columns ? -1 : this.hit.slots.findIndex((used) => used + width <= 4);
      if (slot < 0) { slot = this.hit.slots.length; for (let c = 0; c < (columns ?? 1); c++) this.hit.slots.push(0); }
      if (this.hit.slots.length > 8) { this.hit.slots.length = slot; this.missing("more than 32 parameter floats"); return this.generateConst(uniform.type); }
      p = { uniform, slot, at: this.hit.slots[slot]!, width, columns };
      for (let c = 0; c < (columns ?? 1); c++) this.hit.slots[slot + c]! += width;
      this.hit.params.push(p);
    }
    const mp = this.mp;
    if (p.columns === 3) return `mat3x3<f32>(${mp}[${p.slot}].xyz, ${mp}[${p.slot + 1}].xyz, ${mp}[${p.slot + 2}].xyz)`;
    if (p.columns === 4) return `mat4x4<f32>(${mp}[${p.slot}], ${mp}[${p.slot + 1}], ${mp}[${p.slot + 2}], ${mp}[${p.slot + 3}])`;
    const read = `${mp}[${p.slot}]${p.width === 4 ? "" : "." + "xyzw".slice(p.at, p.at + p.width)}`;
    return uniform.type === "int" || uniform.type === "uint" || uniform.type === "bool" ? fromFloats(uniform.type, read) : read;
  }

  // -- textures: the function's slots, the mip from the ray's footprint
  sample(texture: any, uv: string, lod = ""): string {
    if (this.vertex) { this.missing("a texture (a vertex function has none)"); return "vec4<f32>(0.0)"; }
    if (texture.isCubeTexture || texture.is3DTexture || texture.isDepthTexture || texture.isArrayTexture) { this.missing("a cube, 3D, array or depth texture"); return "vec4<f32>(0.0)"; }
    let k = this.hit.textures.indexOf(texture);
    if (k < 0) k = this.hit.textures.push(texture) - 1;
    if (k >= 8) { this.hit.textures.length = 8; this.missing("more than 8 textures"); return "vec4<f32>(0.0)"; }
    const f = texture.colorSpace === THREE.SRGBColorSpace ? "msample_color" : "msample";
    this.hit.samples = true;
    return `${f}(m, hit, ${k}u, engine_uv(${uv}), exp2(hit.uvd${lod === "" ? "" : ` + (${lod})`}))`;
  }
  needsToWorkingColorSpace(): boolean { return false; }
  generateTexture(texture: any, _property: string, uv: string): string { return this.sample(texture, uv); }
  generateTextureBias(texture: any, _property: string, uv: string, bias: string): string { return this.sample(texture, uv, bias); }
  generateTextureLevel(texture: any, _property: string, uv: string, level: string): string { this.approx("an explicit mip level is read as a bias on the ray's mip"); return this.sample(texture, uv, level); }
  generateTextureGrad(texture: any, _property: string, uv: string): string { this.approx("explicit texture derivatives: the ray's footprint is used"); return this.sample(texture, uv); }
  generateTextureLod(texture: any, _property: string, uv: string): string { return this.sample(texture, uv); }
  generateTextureLoad(): string { this.missing("a texel read by its index"); return "vec4<f32>(0.0)"; }
  isFlipY(): boolean { return false; }

  // -- what only a rasterizer has
  getMethod(method: string, output: string): string {
    if (/^(dFdx|dFdy|fwidth)$/.test(method)) { this.missing(`${method} (screen-space derivatives)`); return "0.0 * abs"; }
    return super.getMethod(method, output);
  }
  getFragCoord(): string { this.missing("the pixel's coordinate (screen space)"); return "vec4<f32>(0.0)"; }
  getFrontFacing(): string { this.approx("front facing is always true (a hit's normal already faces the ray)"); return "true"; }
  getInstanceIndex(): string {
    // Which copy of an instanced mesh a hit is on is the engine's to say (`object_copy_index`); a vertex function
    // moves a mesh that is not instanced.
    if (this.vertex) { this.missing("the instance's index"); return "0u"; }
    return "object_copy_index(hit)";
  }
  getVertexIndex(): string { this.missing("the vertex's index"); return "0u"; }
  getDrawIndex(): string { this.missing("the draw's index"); return "0u"; }
  hasGeometryAttribute(name: string): boolean { return name in (this.vertex ? VERTEX_ATTRIBUTES : ATTRIBUTES); }
}

/** What the builder asks of a renderer while it builds a slot (nothing is drawn). */
const builderRenderer = () => ({
  backend: { utils: { getTextureSampleData: () => ({ primarySamples: 1 }) }, capabilities: { getUniformBufferLimit: () => 65536 }, compatibilityMode: false },
  debug: { diagnostics: { keywords: false } },
  hasFeature: () => false,
  hasCompatibility: () => false,
  getRenderTarget: () => null,
  getMRT: () => null,
  contextNode: null,
  library: null,
});

function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let k = 0; k < text.length; k++) { h ^= text.charCodeAt(k); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * A slot's code as a block of the function (`inner`: its lines, indented as the function's own). three.js names what
 * a slot declares by a count that starts again with each slot (`nodeVar0`): in a block each slot's names are its own.
 */
function block(inner: string): string {
  const lines = inner.split("\n").filter((l) => l.trim() !== "");
  return `    {\n${lines.map((l) => `    ${l}`).join("\n")}\n    }`;
}

/** The 32 parameter floats of a function as its uniforms are now (`builder`: the one its slots were built with). */
function paramsOf(builder: HitBuilder): (frame: NodeMaterialFrame) => number[] {
  const hit = builder.hit;
  const updates = [...hit.updates].map((n) => ({ n, own: ofEachObject(n, builder) }));
  return (frame) => {
    const out = new Array<number>(32).fill(0);
    for (const t of hit.textures) if (t.matrixAutoUpdate === true) t.updateMatrix();
    // What three.js updates itself (the camera's position, a reference to the material) is updated the way its
    // renderer would: the node told what it follows, then updated. (A value of each object has no object to follow
    // in a material's parameters: such a value is not among them, `HitBuilder.param`.)
    for (const { n, own } of updates) {
      if (own || typeof n.update !== "function") continue;
      n.updateReference(frame);
      n.update(frame);
    }
    for (const p of hit.params) {
      const n = p.uniform.node;
      const v = n.value;
      const whole = p.uniform.type === "int" || p.uniform.type === "uint";
      const a: number[] = whole ? [(Number(v) >>> 0) & 0xffff, (Number(v) >>> 0) >>> 16] : typeof v === "number" ? [v] : typeof v === "boolean" ? [v ? 1 : 0] : v === null || v === undefined ? [] : v.isColor ? [v.r, v.g, v.b] : v.toArray();
      if (p.columns) {
        for (let c = 0; c < p.columns; c++) for (let r = 0; r < p.columns; r++) out[(p.slot + c) * 4 + r] = a[c * p.columns + r] ?? 0;
      } else {
        for (let c = 0; c < p.width; c++) out[p.slot * 4 + p.at + c] = a[c] ?? 0;
      }
    }
    return out;
  };
}

/**
 * A node material's positionNode as a vertex function (skin.wgsl `vf_<name>`): the body that sets `p`, the corner's
 * new position in the mesh's own space, from `i: VertIn` and the function's parameters `mp`. Null, with what it
 * needed in `needs`, where it reads what a vertex function is not given.
 */
function compileVertex(material: THREE.Material, node: Node, needs: string[]): CompiledNodeMaterial["vertex"] {
  const builder = new HitBuilder(new THREE.Mesh(new THREE.BoxGeometry(), material), builderRenderer());
  builder.camera = new THREE.PerspectiveCamera();
  builder.scene = new THREE.Scene();
  builder.setShaderStage("fragment");
  builder.mp = "mp";
  builder.vertex = true;
  const getAttribute = (name: string): Node => {
    const a = VERTEX_ATTRIBUTES[name];
    if (a) return T.expression(a[0], a[1]);
    builder.missing(`the vertex attribute "${name}"`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  let flow: { code: string; result: string; vars?: string } | null = null;
  try {
    flow = builder.flowStagesNode(T.overrideNodes(vertexInputs(builder), T.context(node, { getAttribute }), "fragment"), "vec3");
  } catch (err) {
    builder.missing(`something three.js could not build outside a rasterizer (${String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 100)})`);
  }
  if (builder.hit.missing.length > 0 || flow === null) {
    needs.push(...builder.hit.missing);
    return null;
  }
  let helpers: string = builder.getCodes("fragment");
  // (`vert`, not `i`: three.js names a loop's counter `i`.)
  let body = `    let vert = i;\n${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}    p = ${flow.result};\n`;
  const name = `tslv_${fnv1a(body + helpers)}`;
  const own = [...helpers.matchAll(/\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((x) => x[1]!);
  const rename = (text: string) => own.reduce((t, n) => t.replace(new RegExp(`\\b${n}\\b(?=\\s*\\()`, "g"), `${name}_${n}`), text);
  helpers = rename(helpers);
  body = rename(body);
  return { name, code: body, helpers, params: paramsOf(builder) };
}

/** Whether a material is a three.js node material with a surface slot set. */
export function hasNodeSlots(material: THREE.Material): boolean {
  const m = material as unknown as Record<string, unknown>;
  return m.isNodeMaterial === true && SLOTS.some(([slot]) => m[slot] !== null && m[slot] !== undefined);
}

/**
 * Compiles a node material's surface slots into a material function. Pass it to the renderer
 * (`new ThreeRTRenderer({ nodeMaterials: compileNodeMaterial })`), which compiles each node material once, again
 * when `material.needsUpdate` is set, and sends the parameters a frame as its uniforms change.
 *
 * Materials with the same nodes get the same function (its name is a hash of its code), each with its own
 * parameter values and textures.
 */
export function compileNodeMaterial(material: THREE.Material, on: NodeMaterialContext = {}): CompiledNodeMaterial {
  const source = material as unknown as Record<string, Node>;
  // (The object, camera and scene are only what three.js's nodes ask the types of their inputs from.)
  const builder = new HitBuilder(new THREE.Mesh(new THREE.BoxGeometry(), material), builderRenderer());
  builder.camera = new THREE.PerspectiveCamera();
  builder.scene = new THREE.Scene();
  builder.setShaderStage("fragment");
  // An attribute that is a value of each instance: among the instance's four custom floats (the engine's
  // per-instance data, `MatIn.custom`), each after the one before it.
  const instanced: CompiledNodeMaterial["instanced"] = [];
  const getAttribute = (name: string): Node => {
    const size = on.instanced?.[name];
    if (size !== undefined) {
      let slot = instanced.find((k) => k.name === name);
      if (!slot) {
        const at = instanced.reduce((n, k) => n + k.size, 0);
        if (size < 1 || at + size > 4) {
          builder.missing(`more than four floats of per-instance attributes ("${name}")`);
          return T.expression("vec4<f32>(0.0)", "vec4");
        }
        slot = { name, at, size };
        instanced.push(slot);
      }
      return T.expression(`hit.custom${size === 4 ? "" : "." + "xyzw".slice(slot.at, slot.at + size)}`, ["float", "vec2", "vec3", "vec4"][size - 1]!);
    }
    const a = ATTRIBUTES[name];
    if (name === "color") builder.hit.colors = true;
    if (a) return T.expression(a[0], a[1]);
    // (A value stands in so that three.js builds the rest of the slot without a warning of its own; the slot is dropped.)
    builder.missing(`the vertex attribute "${name}"`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  const lines: string[] = [];
  const used: string[] = [];
  const dropped: CompiledNodeMaterial["dropped"] = [];
  const has = (slot: string) => source[slot] !== null && source[slot] !== undefined;
  /** Builds one slot; null (and the slot in `dropped`, what it took given back) where it needs what a hit does not have. */
  const slotValue = (slot: string, type: string): string | null => {
    const back = builder.keep();
    builder.hit.missing = [];
    let flow: { code: string; result: string; vars?: string } | null = null;
    try {
      flow = builder.flowStagesNode(T.overrideNodes(hitInputs(builder), T.context(source[slot], { getAttribute }), "fragment"), type);
    } catch (err) {
      builder.missing(`something three.js could not build outside a rasterizer (${String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 100)})`);
    }
    if (builder.hit.missing.length > 0 || flow === null) {
      dropped.push({ slot, needs: builder.hit.missing, alternative: true });
      back();
      return null;
    }
    used.push(slot);
    lines.push(`    // ${slot}\n${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}`);
    return flow.result;
  };
  const write = (text: string) => { lines[lines.length - 1] += `\n    ${text}`; };

  // A material that shows a colour: a final colour (fragmentNode replaces the whole material, outputNode its result),
  // or the colour of a type no light falls on.
  const unlitType = source.isMeshBasicNodeMaterial === true || source.isLineBasicNodeMaterial === true || source.isPointsNodeMaterial === true || source.isSpriteNodeMaterial === true;
  const final = FINAL.find(has);
  // (three.js multiplies a colour node by the vertex colours where the material has `vertexColors`. A colour that is
  // shown takes them with its unit: the engine's unlit colour has them already.)
  const tinted = material.vertexColors === true;
  let shown = false;
  if (final !== undefined) {
    const v = slotValue(final, "vec4");
    if (v !== null) { shown = true; write(`${shows(v)}${final === "fragmentNode" ? `\n    o.opacity = (${v}).a;` : ""}`); }
  }
  if (!(shown && final === "fragmentNode")) {
    for (const [slot, type, lit] of SLOTS) {
      if (!has(slot)) continue;
      const colour = slot === "colorNode", opacity = slot === "opacityNode";
      // Under a final colour, and on an unlit type, only what cuts the surface out is the material's still: the
      // colour's alpha and the opacity. (three.js lights a material with an outputNode and throws the result away.)
      if ((shown || unlitType) && !colour && !opacity) { if (unlitType && !shown) dropped.push({ slot, needs: ["a lit material (this type shows its colour, no light falls on it)"] }); continue; }
      const v = slotValue(slot, type);
      if (v === null) continue;
      if (colour && shown) write(`o.opacity = (${v}).a;`);
      else if (colour && unlitType) { shown = true; write(`${shows(v)}\n    o.opacity = (${v}).a;`); }
      else if (colour && tinted) { builder.hit.colors = true; write(`o.base = (${v}).rgb * vertex_color(hit);\n    o.opacity = (${v}).a;`); }
      else write(lit(v));
    }
  }
  for (const slot of NO_SLOT) {
    if (source[slot] !== null && source[slot] !== undefined) dropped.push({ slot, needs: ["a slot a material function does not have"] });
  }
  // positionNode: the mesh's vertices moved in its own space, by a vertex function of the engine's skinning pass.
  let vertex: CompiledNodeMaterial["vertex"] = null;
  if (has("positionNode")) {
    const needs: string[] = [];
    vertex = compileVertex(material, source.positionNode, needs);
    if (vertex === null) dropped.push({ slot: "positionNode", needs, alternative: true });
  }
  const surface = used.length > 0;
  if (vertex !== null) used.push("positionNode");
  // Any other slot a material type has (a sprite's scaleNode, the physical material's clearcoatNode, mrtNode): said,
  // not passed over in silence.
  for (const slot in source) {
    const node = source[slot];
    if (!slot.endsWith("Node") || node === null || typeof node !== "object" || node.isNode !== true) continue;
    if (SLOTS.some(([known]) => known === slot) || NO_SLOT.includes(slot) || FINAL.includes(slot) || slot === "positionNode") continue;
    dropped.push({ slot, needs: ["a slot the compiler does not know"] });
  }

  // (`hit`, not `i`: three.js names a loop's counter `i`.)
  let helpers: string = surface ? (builder.hit.samples ? TO_ENGINE_UV : "") + builder.getCodes("fragment") : "";
  let body = lines.map(block).join("\n");
  const animated = /\bhit\.time\b/.test(body + helpers);
  // The helpers of every material share one module in the kernel: their names are made this function's own.
  const name = `tsl_${fnv1a(body + helpers)}`;
  const own = [...helpers.matchAll(/\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((x) => x[1]!);
  const rename = (text: string) => own.reduce((t, n) => t.replace(new RegExp(`\\b${n}\\b(?=\\s*\\()`, "g"), `${name}_${n}`), text);
  helpers = rename(helpers);
  body = rename(body);
  const code = `    let hit = i;\n${body}\n${animated ? "    o.animated = true;\n" : ""}`;

  const hit = builder.hit;
  const params = paramsOf(builder);
  return { name, code, helpers, params, textures: hit.textures, used, dropped, approximations: hit.approximations, shown, surface, vertex, vertexColors: hit.colors, instanced };
}

/**
 * `ThreeRTRenderer` with node materials compiled: what an application written for three.js's `WebGPURenderer`
 * (`three/webgpu`) makes in its place. `nodeMaterials: null` in its parameters turns the compiler off.
 */
export class ThreeRTRenderer extends PathRenderer {
  constructor(parameters: ThreeRTRendererParameters = {}) {
    super({ nodeMaterials: compileNodeMaterial, ...parameters });
  }
}
