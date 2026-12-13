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
// A sprite node material draws quads that face the view, and its vertex stage says where each is (positionNode,
// scaleNode, rotationNode): that part is compiled into a particle function of the engine (particles.wgsl
// `pf_<name>`), which places the quads on the GPU every frame.
//   - a value of each instance (`instanceIndex`, an instanced buffer attribute) is the particle's index and its rows
//     of the system's data; a value of each object (`userData`, a uniform with `onObjectUpdate`) one of the
//     function's parameters, which each object's system has its own of;
//   - what the surface reads of either is carried to the hit by the particle function, in the particle's four
//     custom floats (a rasterizer's varyings).
// This module is the only one of the package that loads three.js's WebGPU build.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { ThreeRTRenderer as PathRenderer } from "./renderer.ts";
import { pointLens, pointSize, pointsDrawn } from "./points.ts";
import { spriteQuad } from "./sprites.ts";
import type { CompiledNodeMaterial, CompiledParticleFunction, NodeMaterialContext, NodeMaterialFrame, ThreeRTRendererParameters } from "./types.ts";

// three.js types neither the builder's internals nor every node: they are used as it uses them itself.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Node = any;
const T = TSL as unknown as Record<string, any>;
const Builder = (THREE as unknown as { WGSLNodeBuilder: new (object: unknown, renderer: unknown) => any }).WGSLNodeBuilder;
const BaseBuilder = Object.getPrototypeOf(Builder.prototype) as { getUniformFromNode(node: Node, type: string, shaderStage: string, name: string | null): any };
const OverrideContext = (THREE as unknown as { OverrideContextNode: new (overrides: Map<Node, (builder: any) => Node>, flowNode: Node, shaderStage: string) => Node }).OverrideContextNode;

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
/**
 * Where a point of a `THREE.Points` is in its object's space: the particle's centre (the pivot the engine gives a
 * hit on a particle) taken back by the object's matrix. A helper of the function that reads it, as the kernel's
 * `object_local_position` is of the hit's own place: Metal's compiler fails on the translucency pass's kernel where a
 * material function calls `object_local_point` itself at more than one place.
 */
const POINT_PLACE = "fn point_place ( i : MatIn ) -> vec3<f32> { return object_local_point( i, i.op ); }\n";

/** three.js's standard surface inputs -> what the path tracer knows at a hit. */
function hitInputs(builder: any): [Node, () => Node][] {
  const e = (code: string, type: string) => () => T.expression(code, type);
  const list: [string, () => Node][] = [
    // (A point of a `THREE.Points` is one vertex: what three.js has of it is the same all over its quad, and its
    // place the particle's centre, which the engine gives a hit on a particle as the object's pivot.)
    ["positionWorld", e(builder.vertices === true ? "hit.op" : "hit.wp", "vec3")],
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
    // (At a hit on a particle the pivot is the particle's own centre: its object's place is the matrix's.)
    ["modelPosition", e(builder.carries === true ? "object_matrix(hit)[3].xyz" : "hit.op", "vec3")],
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

/** A particle function's input and parameters as the compiled code names them (three.js names a loop's counter `i`). */
const PART = "threert_i";
const PART_PARAMS = "threert_p";

/**
 * three.js's inputs -> what a particle function knows: which of the object's quads it places, the object's matrix,
 * the camera, and the clock. It places a quad whole, so what differs from one corner to the next is not its.
 */
function particleInputs(builder: any): [Node, () => Node][] {
  const e = (code: string, type: string) => () => T.expression(code, type);
  const corner = (name: string, type: string, zero: string): [string, () => Node] => [name, () => { builder.missing(`${name} (a value of each corner: a particle function places the quad whole)`); return T.expression(zero, type); }];
  // (The quads of a `THREE.Points` are its vertices: where one is in the object's space is a row of its data.)
  const vertex = (name: string): [string, () => Node] => (builder.vertices === true ? [name, () => T.expression(builder.row("position", "vec3"), "vec3")] : corner(name, "vec3", "vec3<f32>(0.0)"));
  const list: [string, () => Node][] = [
    ["time", e(`${PART}.time`, "float")],
    ["instanceIndex", e(`${PART}.index`, "uint")],
    ...["vertexIndex", "drawIndex"].map((name): [string, () => Node] => [name, () => { builder.missing(`${name} (a rasterizer's count)`); return T.expression("0u", "uint"); }]),
    ["modelWorldMatrix", e(`${PART}.matrix`, "mat4")],
    ["modelPosition", e(`${PART}.pivot`, "vec3")],
    ["modelScale", e(`vec3<f32>(length(${PART}.matrix[0].xyz), length(${PART}.matrix[1].xyz), length(${PART}.matrix[2].xyz))`, "vec3")],
    ["cameraPosition", e(`${PART}.cam`, "vec3")],
    // (The camera's matrix is one of three.js's uniforms: a parameter.)
    ["modelViewMatrix", () => T.cameraViewMatrix.mul(T.expression(`${PART}.matrix`, "mat4"))],
    ...["positionLocal", "positionGeometry"].map(vertex),
    ...["positionWorld", "positionView", "positionViewDirection", "positionWorldDirection", "normalLocal", "normalGeometry", "normalWorld", "normalWorldGeometry", "normalView", "normalViewGeometry", "tangentWorld", "bitangentWorld", "tangentView", "bitangentView"].map((name) => corner(name, "vec3", "vec3<f32>(0.0)")),
    ...["modelWorldMatrixInverse"].map((name): [string, () => Node] => [name, () => { builder.missing(`${name} (a particle function is given the object's matrix, not its inverse)`); return T.expression("mat4x4<f32>()", "mat4"); }]),
    ...["modelDirection", "modelViewPosition"].map((name): [string, () => Node] => [name, () => { builder.missing(`${name} (a value a particle function is not given)`); return T.expression("vec3<f32>(0.0)", "vec3"); }]),
  ];
  return list.filter(([name]) => T[name] !== undefined && T[name] !== null).map(([name, f]) => [T[name], f]);
}

/** A value the surface reads of an instance or of the object, among the particle's four custom floats. */
interface Carried { source: Node; type: string; at: number; size: number }
/** An attribute that is a value of each instance, among a particle's rows of data. */
interface Row { source: Node | string; row: number; at: number; size: number }

/** Floats a value of a type takes where it is carried or kept in a row; an integer of 32 bits is two halves, kept whole. */
const FLOATS: Record<string, number> = { float: 1, bool: 1, int: 2, uint: 2, vec2: 2, vec3: 3, color: 3, vec4: 4, ivec2: 2, ivec3: 3, ivec4: 4, uvec2: 2, uvec3: 3, uvec4: 4 };
/** The WGSL that reads a value of `type` from floats (`f`: a float or a vector of the type's `FLOATS`). */
function fromFloats(type: string, f: string): string {
  if (type === "uint") return `(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "int") return `bitcast<i32>(u32((${f}).x) | (u32((${f}).y) << 16u))`;
  if (type === "bool") return `((${f}) != 0.0)`;
  const n = /^([iu])vec([234])$/.exec(type);
  return n ? `vec${n[2]}<${n[1]}32>(${f})` : f;
}
/** The floats of a value `v` of `type`, each as WGSL. */
function toFloats(type: string, v: string): string[] {
  if (type === "uint") return [`f32((${v}) & 0xffffu)`, `f32((${v}) >> 16u)`];
  if (type === "int") return [`f32(bitcast<u32>(${v}) & 0xffffu)`, `f32(bitcast<u32>(${v}) >> 16u)`];
  if (type === "bool") return [`select(0.0, 1.0, ${v})`];
  if (type === "float") return [v];
  const n = FLOATS[type]!;
  return [..."xyzw".slice(0, n)].map((c) => (/^[iu]vec/.test(type) ? `f32((${v}).${c})` : `(${v}).${c}`));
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

/** Whether a node is that of a buffer attribute (`bufferAttribute`, `instancedBufferAttribute` and their kin). */
const isAttributeBuffer = (n: Node): boolean => typeof n.getInputType === "function" && n.isBufferNode === true && n.getInputType() === "bufferAttribute";

/**
 * three.js's overrides by node, and the nodes of buffer attributes as they are met: such a node is made where it is
 * used, often inside a function that is called while the slot is built, so no list made before can name it.
 */
class Overrides extends Map<Node, (builder: any) => Node> {
  private readonly made = new Map<Node, (builder: any) => Node>();
  private readonly attribute: (node: Node) => Node;
  constructor(list: [Node, () => Node][], attribute: (node: Node) => Node) {
    super();
    this.attribute = attribute;
    // (As three.js's `overrideNodes` does for a stage: what flows to the other stage is the node itself.)
    for (const [node, f] of list) this.set(node, (builder: any) => (builder.shaderStage === "fragment" ? f() : node));
  }
  override get(node: Node): ((builder: any) => Node) | undefined {
    const known = super.get(node);
    if (known !== undefined || !isAttributeBuffer(node)) return known;
    let f = this.made.get(node);
    if (!f) {
      f = () => this.attribute(node);
      this.made.set(node, f);
    }
    return f;
  }
}

class HitBuilder extends Builder {
  /**
   * What is built is evaluated at the hits of rays, not by a rasterizer: what a node reads to say which of two
   * things it is here (`rayTraced` of `@threert/three/nodes`, or a function of an application's own).
   */
  readonly isRayTraced = true;
  /** The parameters' array as the function names it: a material function's material's, a vertex or particle function's own. */
  mp = "m.mp";
  /** What is built: a material function (at a hit), a vertex function, or a particle function. The last two have no textures. */
  kind: "hit" | "vertex" | "particle" = "hit";
  /**
   * A material function of quads that a particle function places: what it reads of an instance or of the object is
   * carried to the hit by that function, in the particle's four custom floats.
   */
  carries = false;
  /**
   * The functions of a `THREE.Points`, a quad each vertex: a particle function's `positionLocal` is the vertex's
   * row of the data, and a material function's the particle's centre.
   */
  vertices = false;
  hit: { params: Param[]; slots: number[]; textures: THREE.Texture[]; missing: string[]; approximations: string[]; samples: boolean; places: boolean; colors: boolean; carried: Carried[]; rows: Row[]; rowsUsed: number[]; updates: Set<Node> } = { params: [], slots: [], textures: [], missing: [], approximations: [], samples: false, places: false, colors: false, carried: [], rows: [], rowsUsed: [], updates: new Set() };

  /** The nodes three.js updates as a frame, a render or an object begins, as the slots built have them. */
  addNode(node: Node): void {
    super.addNode(node);
    if (typeof node.updateType === "string" && node.updateType !== "none") this.hit.updates.add(node);
  }
  /** What the builder has taken for the slots built so far: given back when a slot is dropped. */
  keep(): () => void {
    const h = this.hit;
    const kept = { params: h.params.length, slots: [...h.slots], textures: h.textures.length, carried: h.carried.length, rows: h.rows.length, rowsUsed: [...h.rowsUsed], updates: new Set(h.updates) };
    return () => {
      h.params.length = kept.params;
      h.slots = kept.slots;
      h.textures.length = kept.textures;
      h.carried.length = kept.carried;
      h.rows.length = kept.rows;
      h.rowsUsed = kept.rowsUsed;
      h.updates = kept.updates;
    };
  }

  /**
   * A value the surface reads of an instance or of the object (`source`: the node that is it), read at the hit from
   * the particle's custom floats; the particle function builds the same node and writes it there.
   */
  carry(source: Node, type: string): string {
    let c = this.hit.carried.find((k) => k.source === source);
    if (!c) {
      const size = FLOATS[type];
      const at = this.hit.carried.reduce((n, k) => n + k.size, 0);
      if (size === undefined) { this.missing(`a value of type ${type} of each instance or object`); return this.generateConst(type); }
      if (at + size > 4) { this.missing("more than four floats of each instance's and the object's values at a hit"); return this.generateConst(type); }
      c = { source, type, at, size };
      this.hit.carried.push(c);
    }
    return fromFloats(c.type, `hit.custom${c.size === 4 ? "" : "." + "xyzw".slice(c.at, c.at + c.size)}`);
  }
  /** An attribute that is a value of each instance (`source`: its node, or its name in the geometry), read from the particle's rows of data. */
  row(source: Node | string, type: string): string {
    // (Two nodes of one buffer attribute are one place in the rows.)
    const same = (a: Node | string, b: Node | string) => a === b || (typeof a !== "string" && typeof b !== "string" && a.value === b.value && a.bufferStride === b.bufferStride && a.bufferOffset === b.bufferOffset);
    let r = this.hit.rows.find((k) => same(k.source, source));
    if (!r) {
      const size = { float: 1, int: 1, uint: 1, vec2: 2, vec3: 3, vec4: 4, ivec2: 2, ivec3: 3, ivec4: 4, uvec2: 2, uvec3: 3, uvec4: 4 }[type];
      if (size === undefined) { this.missing(`an attribute of type ${type} of each instance`); return this.generateConst(type); }
      let row = this.hit.rowsUsed.findIndex((used) => used + size <= 4);
      if (row < 0) row = this.hit.rowsUsed.push(0) - 1;
      if (row >= 8) { this.hit.rowsUsed.length = 8; this.missing("more than 8 vec4 of attributes of each instance"); return this.generateConst(type); }
      r = { source, row, at: this.hit.rowsUsed[row]!, size };
      this.hit.rowsUsed[row]! += size;
      this.hit.rows.push(r);
    }
    const read = `pdata(${PART}, ${r.row}u)${r.size === 4 ? "" : "." + "xyzw".slice(r.at, r.at + r.size)}`;
    // (The rows are floats: an attribute of integers is read back as them.)
    const cast = type === "int" ? "i32" : type === "uint" ? "u32" : /^[iu]vec/.test(type) ? `vec${type[4]}<${type[0]}32>` : "";
    return cast === "" ? read : `${cast}(${read})`;
  }
  /**
   * Builds `node` as a value of `type` in the function: `inputs` in place of three.js's own inputs, `getAttribute`
   * for the geometry's attributes by name, the nodes of buffer attributes as `attributeBuffer` has them.
   */
  flowAs(node: Node, type: string, inputs: [Node, () => Node][], getAttribute: (name: string) => Node): { code: string; result: string; vars?: string } {
    return this.flowStagesNode(new OverrideContext(new Overrides(inputs, (n) => this.attributeBuffer(n)), T.context(node, { getAttribute }), "fragment"), type);
  }
  /** What stands for the node of a buffer attribute (`Overrides`). */
  attributeBuffer(node: Node): Node {
    const type: string = node.getNodeType(this);
    const zero = () => T.expression(this.generateConst(type), type);
    if (node.instanced !== true) { this.missing("a vertex attribute given as a buffer (bufferAttribute)"); return zero(); }
    if (this.kind === "particle") return T.expression(this.row(node, type), type);
    if (this.kind === "hit" && this.carries) return T.expression(this.carry(node, type), type);
    this.missing("an attribute of each instance given as a buffer (instancedBufferAttribute): quads that face the view have them, a mesh's copies their geometry's attributes by name");
    return zero();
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
      // A value of each object (three.js updates it as it draws each): a particle function's parameters are its
      // object's; a material's are not, and what its function reads of the object is carried or not there.
      let owner: Node = null;
      for (const n of this.hit.updates) if (n === uniform.node || n.node === uniform.node) { owner = n; break; }
      if (owner !== null && this.kind !== "particle" && ofEachObject(owner, this)) {
        if (this.kind === "hit" && this.carries) return this.carry(owner, uniform.type);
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
    if (this.kind !== "hit") { this.missing(`a texture (a ${this.kind} function has none)`); return "vec4<f32>(0.0)"; }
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
    // Which copy of an instanced mesh a hit is on is the engine's to say (`object_copy_index`), and which of its
    // node's particles; a vertex function moves a mesh that is not instanced.
    if (this.kind === "vertex") { this.missing("the instance's index"); return "0u"; }
    return this.kind === "particle" ? `${PART}.index` : "object_copy_index(hit)";
  }
  getVertexIndex(): string { this.missing("the vertex's index"); return "0u"; }
  getDrawIndex(): string { this.missing("the draw's index"); return "0u"; }
  hasGeometryAttribute(name: string): boolean { return this.kind === "particle" ? false : name in (this.kind === "vertex" ? VERTEX_ATTRIBUTES : ATTRIBUTES); }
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

/**
 * The 32 parameter floats of a function as its uniforms are now (`hit`: its builder's parameters and textures), for
 * the object in `frame.object` where the function is an object's (a particle function).
 */
function paramsOf(builder: HitBuilder): (frame: NodeMaterialFrame) => number[] {
  const hit = builder.hit;
  // (A particle function's parameters are its object's: every node is updated, for the frame's object.)
  const updates = [...hit.updates].map((n) => ({ n, own: builder.kind !== "particle" && ofEachObject(n, builder) }));
  return (frame) => {
    const out = new Array<number>(32).fill(0);
    for (const t of hit.textures) if (t.matrixAutoUpdate === true) t.updateMatrix();
    // What three.js updates itself (the camera's position, a reference to the material or the object) is updated
    // the way its renderer would: the node told what it follows, then updated. (A value of each object has no
    // object to follow in a material's parameters: such a value is not among them, `HitBuilder.param`.)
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
  builder.kind = "vertex";
  const getAttribute = (name: string): Node => {
    const a = VERTEX_ATTRIBUTES[name];
    if (a) return T.expression(a[0], a[1]);
    builder.missing(`the vertex attribute "${name}"`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  let flow: { code: string; result: string; vars?: string } | null = null;
  try {
    flow = builder.flowAs(node, "vec3", vertexInputs(builder), getAttribute);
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

/** The slots of a sprite node material that say where its quads are: a particle function's (`sizeNode`: a points material's). */
const PLACEMENT = ["positionNode", "scaleNode", "rotationNode", "sizeNode"];
/** Half of what the renderer draws to, across and up, in three.js's logical units: a point's size is in them. */
const HALF_SCREEN = T.uniform(new THREE.Vector2(1, 1)).onRenderUpdate(({ renderer }: { renderer: { getSize(v: THREE.Vector2): THREE.Vector2 } }, self: { value: THREE.Vector2 }) => { renderer.getSize(self.value).multiplyScalar(0.5); });
/** The camera's projection across and up, and whether it is a perspective (points.ts `pointLens`). */
const LENS = T.uniform(new THREE.Vector3(1, 1, 1)).onRenderUpdate(({ camera }: { camera: THREE.Camera }, self: { value: THREE.Vector3 }) => { pointLens(camera, self.value); });
/** The points drawn of a `THREE.Points`' geometry, from one up to another (its `drawRange`): the object's. */
const DRAWN = T.uniform(new THREE.Vector2(0, 0)).onObjectUpdate(({ object }: { object: THREE.Points }, self: { value: THREE.Vector2 }) => { const d = pointsDrawn(object.geometry); self.value.set(d.first, d.end); });

/**
 * A sprite node material's vertex stage as a particle function (particles.wgsl `pf_<name>`): where three.js puts the
 * quad of each instance, by the material's positionNode (in the object's space), scaleNode (times the object's
 * scale) and rotationNode (the material's `rotation` without one), in the plane of the view. `carried`: what the
 * material's surface reads of an instance or of the object, which the function writes into the particle's custom
 * floats. A slot that needs what the function is not given is dropped: the quad is placed without it.
 *
 * A points node material's (`on.points`) quad has a size in pixels instead: its sizeNode or the material's `size`,
 * times the scaleNode, in the renderer's logical pixels; with `sizeAttenuation`, under a perspective camera, times
 * half the renderer's height over the depth along the view, as three.js has it from its WebGL renderer (so a size
 * of 1 spans the tangent of half the view's angle, at any distance). What a pixel spans in the world is the
 * camera's projection's to say, not the engine's output's: the size is three.js's whatever resolution is traced.
 * The quad is turned by a rotationNode only, before it is sized (three.js turns the corner, then scales it along
 * the screen's axes), and the object's scale is not its.
 */
function compileParticle(material: THREE.Material, on: NonNullable<NodeMaterialContext["particles"]>, instanced: Record<string, number> | undefined, carried: Carried[], used: string[], dropped: CompiledNodeMaterial["dropped"]): CompiledParticleFunction {
  const source = material as unknown as Record<string, Node>;
  const builder = new HitBuilder(new THREE.Mesh(new THREE.BoxGeometry(), material), builderRenderer());
  builder.camera = new THREE.PerspectiveCamera();
  builder.scene = new THREE.Scene();
  builder.setShaderStage("fragment");
  builder.mp = PART_PARAMS;
  builder.kind = "particle";
  const getAttribute = (name: string): Node => {
    const size = instanced?.[name];
    if (size !== undefined && size >= 1 && size <= 4) {
      const type = ["float", "vec2", "vec3", "vec4"][size - 1]!;
      return T.expression(builder.row(name, type), type);
    }
    builder.missing(`the vertex attribute "${name}" (a value of each corner: a particle function places the quad whole)`);
    return T.expression("vec4<f32>(0.0)", "vec4");
  };
  // Each value in a block of its own (three.js's names are a block's), written to a variable of the function.
  const blocks: string[] = [];
  const value = (node: Node, type: string, write: (v: string) => string, needs: string[] = []): boolean => {
    const back = builder.keep();
    builder.hit.missing = [];
    let flow: { code: string; result: string; vars?: string } | null = null;
    try {
      flow = builder.flowAs(node, type, particleInputs(builder), getAttribute);
    } catch (err) {
      builder.missing(`something three.js could not build outside a rasterizer (${String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 100)})`);
    }
    if (builder.hit.missing.length > 0 || flow === null) {
      needs.push(...builder.hit.missing);
      back();
      return false;
    }
    blocks.push(`${block(`${(flow.vars ?? "").replace(/^\t*/gm, "    ")}\n${flow.code.replace(/^\t+/gm, "    ")}\n    ${write(flow.result)}`)}\n`);
    return true;
  };
  const slot = (name: string, node: Node, type: string, write: (v: string) => string) => {
    const needs: string[] = [];
    if (value(node, type, write, needs)) used.push(name);
    else dropped.push({ slot: name, needs, alternative: true });
  };
  const has = (name: string) => source[name] !== null && source[name] !== undefined;
  const vertices = on.vertices === true;
  builder.vertices = vertices;
  const placed = has("positionNode") && (slot("positionNode", T.vec3(source.positionNode), "vec3", (v) => `q_position = ${v};`), used.includes("positionNode"));
  // (A point of a `THREE.Points` is where its vertex is, unless a positionNode says.)
  if (!placed && vertices) value(T.expression(builder.row("position", "vec3"), "vec3"), "vec3", (v) => `q_position = ${v};`);
  if (has("scaleNode")) slot("scaleNode", T.vec2(source.scaleNode), "vec2", (v) => `q_scale = ${v};`);
  const points = on.points === true;
  const attenuated = (material as unknown as { sizeAttenuation?: boolean }).sizeAttenuation !== false;
  // (Without a rotationNode, or where it could not be built: the material's `rotation`, as three.js has it. A points
  // material's quad is turned by a node only.)
  const turned = has("rotationNode") && (slot("rotationNode", T.float(source.rotationNode), "float", (v) => `q_turn = ${v};`), used.includes("rotationNode"));
  if (!turned && !points) value(T.float(T.materialRotation), "float", (v) => `q_turn = ${v};`);
  if (points) {
    const sized = has("sizeNode") && (slot("sizeNode", T.vec2(source.sizeNode), "vec2", (v) => `q_pixels = ${v};`), used.includes("sizeNode"));
    if (!sized) value(T.vec2(T.materialPointSize), "vec2", (v) => `q_pixels = ${v};`);
    value(HALF_SCREEN, "vec2", (v) => `q_screen = ${v};`);
    value(LENS, "vec3", (v) => `q_lens = ${v};`);
  }
  if (vertices) value(DRAWN, "vec2", (v) => `q_drawn = ${v};`);
  // The point the quad is held at (a sprite's `center`), and the quad's extent where it is a geometry's.
  if (on.center) value(T.reference("center", "vec2"), "vec2", (v) => `q_center = ${v};`);
  if (on.rect) {
    const rect = T.uniform(new THREE.Vector4(-0.5, -0.5, 0.5, 0.5)).onObjectUpdate(({ object }: { object: THREE.Mesh | null }, self: { value: THREE.Vector4 }) => {
      const g = object?.geometry;
      if (!g) return;
      if (g.boundingBox === null) g.computeBoundingBox();
      const b = g.boundingBox!;
      if (b.isEmpty()) self.value.set(-0.5, -0.5, 0.5, 0.5);
      else self.value.set(b.min.x, b.min.y, b.max.x, b.max.y);
    });
    value(rect, "vec4", (v) => `q_rect = ${v};`);
  }
  // What the surface reads of the instance or the object: the same nodes, built here, into the custom floats.
  for (const c of carried) {
    const needs: string[] = [];
    const ok = value(c.source, c.type, (v) => `let q_value = ${v};\n${toFloats(c.type, "q_value").map((f, k) => `    q_custom.${"xyzw"[c.at + k]} = ${f};`).join("\n")}`, needs);
    // (The surface built it; a particle function is given less of some things, and says so: the surface reads zero.)
    if (!ok) dropped.push({ slot: "what the surface reads of each instance or object", needs, alternative: true });
  }
  let helpers: string = builder.getCodes("fragment");
  // A sprite's unit is the object's scale; a point's is pixels (points.ts `pointSize`).
  const sized = points
    ? pointSize({ pixels: "q_pixels * q_scale", screen: "q_screen", lens: "q_lens", attenuated: attenuated ? "true" : "false" })
    : { size: "vec2<f32>(length(i.matrix[0].xyz), length(i.matrix[1].xyz)) * q_scale", onScreen: attenuated ? "false" : "true" };
  let body = `    let ${PART} = i;\n    let ${PART_PARAMS} = p;\n    var q_position = vec3<f32>(0.0);\n    var q_scale = vec2<f32>(1.0);\n    var q_turn = 0.0;\n    var q_center = vec2<f32>(0.5);\n    var q_rect = vec4<f32>(-0.5, -0.5, 0.5, 0.5);\n    var q_custom = vec4<f32>(0.0);\n${points ? "    var q_pixels = vec2<f32>(1.0);\n    var q_screen = vec2<f32>(1.0);\n    var q_lens = vec3<f32>(1.0);\n" : ""}${vertices ? "    var q_drawn = vec2<f32>(0.0);\n" : ""}${blocks.join("")}`
    + `    let q_at = (i.matrix * vec4<f32>(q_position, 1.0)).xyz;\n`
    + spriteQuad({ at: "q_at", turn: "q_turn", size: sized.size, onScreen: sized.onScreen, offset: "0.5 * (q_rect.xy + q_rect.zw) - (q_center - vec2<f32>(0.5))", extent: "q_rect.zw - q_rect.xy", sizedAfter: points, ...(vertices ? { visible: "f32(i.index) >= q_drawn.x && f32(i.index) < q_drawn.y" } : {}) })
    + `    o.custom = q_custom;\n`;
  const name = `tslp_${fnv1a(body + helpers)}`;
  const own = [...helpers.matchAll(/\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((x) => x[1]!);
  const rename = (text: string) => own.reduce((t, n) => t.replace(new RegExp(`\\b${n}\\b(?=\\s*\\()`, "g"), `${name}_${n}`), text);
  helpers = rename(helpers);
  body = rename(body);

  const rows = builder.hit.rows;
  const count = builder.hit.rowsUsed.length;
  /** The buffer attribute a row is read from on an object: the node's own, or the geometry's by name. */
  const attributeOf = (r: Row, object: THREE.Object3D): { get(k: number, c: number): number; count: number; version: number } | null => {
    if (typeof r.source === "string") {
      const a = (object as THREE.Mesh).geometry?.getAttribute(r.source) as THREE.BufferAttribute | undefined;
      return a ? { get: (k, c) => a.getComponent(k, c), count: a.count, version: a.version } : null;
    }
    const n = r.source;
    const a = (n.attribute ?? (n.value?.isBufferAttribute === true ? n.value : null)) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
    if (a !== null) return { get: (k, c) => a.getComponent(k, c), count: a.count, version: (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute === true ? (a as THREE.InterleavedBufferAttribute).data.version : (a as THREE.BufferAttribute).version };
    // (An array given as it is: `stride` numbers an instance, the value `offset` into them.)
    const array = n.value as ArrayLike<number> | null;
    if (array === null || typeof array.length !== "number") return null;
    const stride = n.bufferStride || r.size;
    return { get: (k, c) => array[k * stride + n.bufferOffset + c] ?? 0, count: Math.floor(array.length / stride), version: 0 };
  };
  return {
    name,
    code: body,
    helpers,
    params: paramsOf(builder),
    rows: count,
    data(object, particles, element) {
      const out = new Float32Array(particles * count * 4);
      for (const r of rows) {
        const a = attributeOf(r, object);
        if (a === null) continue;
        for (let k = 0; k < particles; k++) {
          const e = element ? element(k) : k;
          if (!(e >= 0 && e < a.count)) continue;
          for (let c = 0; c < r.size; c++) out[(k * count + r.row) * 4 + r.at + c] = a.get(e, c);
        }
      }
      return out;
    },
    dataVersion(object) {
      return rows.map((r) => attributeOf(r, object)?.version ?? -1).join(",");
    },
    own: points || PLACEMENT.some(has) || carried.length > 0,
  };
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
  builder.carries = on.particles !== undefined;
  builder.vertices = on.particles?.vertices === true;
  // An attribute that is a value of each instance: among the instance's four custom floats (the engine's
  // per-instance data, `MatIn.custom`), each after the one before it. On quads a particle function places, that
  // function carries it there with whatever else the surface reads of the instance.
  const instanced: CompiledNodeMaterial["instanced"] = [];
  const named = new Map<string, Node>();
  const getAttribute = (name: string): Node => {
    // (Where a point of a `THREE.Points` is in its object's space: the particle's centre taken back, not carried.)
    if (builder.vertices && name === "position") { builder.hit.places = true; return T.expression("point_place(hit)", "vec3"); }
    const size = on.instanced?.[name];
    if (size !== undefined && on.particles !== undefined && size >= 1 && size <= 4) {
      const type = ["float", "vec2", "vec3", "vec4"][size - 1]!;
      if (!named.has(name)) named.set(name, T.attribute(name, type));
      return T.expression(builder.carry(named.get(name), type), type);
    }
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
  // Each slot's code, with what is written of its value after it: a block of the function.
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
      flow = builder.flowAs(source[slot], type, hitInputs(builder), getAttribute);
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
  // The points of a `THREE.Points` whose material shows its geometry's colours: three.js multiplies what the material
  // shows by the vertex's colour, here a value of each point that its particle function carries to the hit (a
  // mesh's vertex colours are the engine's to multiply by).
  let tints = false;
  const colours = on.particles?.vertices === true && tinted ? on.instanced?.color : undefined;
  if (colours === 3 || colours === 4) {
    const type = colours === 4 ? "vec4" : "vec3";
    if (!named.has("color")) named.set("color", T.attribute("color", type));
    const back = builder.keep();
    builder.hit.missing = [];
    const c = builder.carry(named.get("color"), type);
    if (builder.hit.missing.length > 0) {
      dropped.push({ slot: "vertexColors", needs: builder.hit.missing });
      back();
    } else {
      lines.push(`    // vertexColors\n    o.emissive = o.emissive * (${c}).rgb;\n    o.base = o.base * (${c}).rgb;${colours === 4 ? `\n    o.opacity = o.opacity * (${c}).a;` : ""}`);
      tints = true;
    }
  }
  // positionNode: the mesh's vertices moved in its own space, by a vertex function of the engine's skinning pass.
  // (Of quads that face the view it is where each quad is: the particle function's, below.)
  let vertex: CompiledNodeMaterial["vertex"] = null;
  if (has("positionNode") && on.particles === undefined) {
    const needs: string[] = [];
    vertex = compileVertex(material, source.positionNode, needs);
    if (vertex === null) dropped.push({ slot: "positionNode", needs, alternative: true });
  }
  const surface = used.length > 0 || tints;
  if (vertex !== null) used.push("positionNode");
  // The placement of quads that face the view, with what the surface reads of each instance and of the object.
  const particle = on.particles === undefined ? null : compileParticle(material, on.particles, on.instanced, builder.hit.carried, used, dropped);
  // Any other slot a material type has (a sprite's scaleNode, the physical material's clearcoatNode, mrtNode): said,
  // not passed over in silence.
  for (const slot in source) {
    const node = source[slot];
    if (!slot.endsWith("Node") || node === null || typeof node !== "object" || node.isNode !== true) continue;
    if (SLOTS.some(([known]) => known === slot) || NO_SLOT.includes(slot) || FINAL.includes(slot) || slot === "positionNode" || (particle !== null && PLACEMENT.includes(slot))) continue;
    dropped.push({ slot, needs: ["a slot the compiler does not know"] });
  }

  // (`hit`, not `i`: three.js names a loop's counter `i`.)
  let helpers: string = surface ? (builder.hit.samples ? TO_ENGINE_UV : "") + (builder.hit.places ? POINT_PLACE : "") + builder.getCodes("fragment") : "";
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
  return { name, code, helpers, params, textures: hit.textures, used, dropped, approximations: hit.approximations, shown, surface, vertex, vertexColors: hit.colors, instanced, particle };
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
