// New paint on an object whose colours come from a picture, or from a colour of each instance. Both are multiplied with
// the paint, and red leather times blue is black. So the hue of those gives way where there is paint, and only their
// light and dark stay: the grain of the wood, the one tree that is darker than the next.
//
// The game's shader stays as it is, with a few lines around the place where it reads the colours. That is done for both
// kinds of renderer: WebGL's shaders are text, and WebGPU's are nodes.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { readPixels } from "./pixels.ts";

type AnyMaterial = THREE.Material & Record<string, any>;
type Uniforms = Record<string, { value: unknown }>;

/** The vertex attribute: the paint's share of the colour, and what takes the light of all that gives way to 1. */
export const PAINT = "editPaint";
/** What gives way: a picture, colours of instances, or both. */
export const PICTURE = 1, INSTANCES = 2;
/** The light of a picture that can't be read. */
const USUAL = 0.25;
/** How much lighter than the paint the lightest spots may get. */
const TOP = 1.6;

const linear = (v: number) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const light = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const gain = (sum: number, weight: number) => Math.round(100 / Math.min(1, Math.max(0.02, weight ? sum / weight : USUAL))) / 100;

/** What there is on a mesh that new paint would only tint. */
export function hues(mesh: THREE.Mesh, material: AnyMaterial): number {
  if (!material.color?.isColor) return 0;
  return (material.map?.isTexture && !material.map.isRenderTargetTexture ? PICTURE : 0) | ((mesh as THREE.InstancedMesh).isInstancedMesh && (mesh as THREE.InstancedMesh).instanceColor ? INSTANCES : 0);
}

/** What takes the picture's light to 1, on average where the paint is. `covers`: how much of each vertex it is. `ready`: the
 *  picture is there. */
export function pictureGain(map: THREE.Texture, uv: ArrayLike<number> | undefined, covers: Float32Array): { gain: number; ready: boolean } {
  const { data, width, height, most } = readPixels(map), at = new THREE.Vector2();
  if (!data || !uv || uv.length !== covers.length * 2) return { gain: 1 / USUAL, ready: !!width };
  if (map.matrixAutoUpdate) map.updateMatrix();
  // Before r152 a texture says it in another field.
  const decode = (map.colorSpace === undefined ? (map as unknown as { encoding?: number }).encoding === 3001 : map.colorSpace === THREE.SRGBColorSpace) ? linear : (v: number) => v, place = (v: number, size: number) => Math.min(size - 1, Math.floor((v - Math.floor(v)) * size));
  let sum = 0, weight = 0;
  for (let i = 0, step = Math.max(1, Math.floor(covers.length / 4000)); i < covers.length; i += step) if (covers[i] > 0) {
    at.set(uv[i * 2], uv[i * 2 + 1]).applyMatrix3(map.matrix);
    const o = (place(map.flipY ? 1 - at.y : at.y, height) * width + place(at.x, width)) * 4, w = covers[i] * data[o + 3] / most;
    sum += w * light(decode(data[o] / most), decode(data[o + 1] / most), decode(data[o + 2] / most));
    weight += w;
  }
  return { gain: gain(sum, weight), ready: true };
}

/** What takes the light of the instances' colours to 1. */
export function instanceGain({ instanceColor: c, count }: THREE.InstancedMesh): number {
  let sum = 0;
  const n = Math.min(count, c!.count);
  for (let i = 0; i < n; i++) sum += light(c!.getX(i), c!.getY(i), c!.getZ(i));
  return gain(sum, n);
}

/** Whether three.js has nodes here. Without them it draws with WebGL's shaders. */
export const NODES = !!TSL.attribute;

/** Lets the hues give way on a copy of one of the game's materials. `tints`: the instances' colours, for a copy that only
 *  their mesh wears. As nodes, the copy has them in its colour, and the mesh is to be drawn without. Returns the fields that
 *  are its own from then on. */
export function fadeIn(clone: AnyMaterial, base: AnyMaterial, what: number, tints?: THREE.InstancedBufferAttribute): string[] {
  const code = compile(clone, base, what), nodes = colorNode(base, what, tints);
  if (nodes) clone.colorNode = nodes;
  return nodes ? [...code, "colorNode"] : code;
}

// ------------------------------------------------------------------------------------------------ WebGL

const HEAD = `attribute vec4 ${PAINT};\nvarying vec4 vEditPaint;\n`;
const LIGHT = "vec3(0.2126, 0.7152, 0.0722)";
// The instance's colour tints what is no paint. How light it is goes along with the paint.
const VERTEX = `vEditPaint = ${PAINT};
#include <color_vertex>
#ifdef USE_INSTANCING_COLOR
  vEditPaint.a *= dot(instanceColor.rgb, ${LIGHT});
  vColor.rgb += ${PAINT}.rgb * (1.0 - instanceColor.rgb);
#endif`;
// The picture is read by itself, on white: the name that three.js has for its colour changes from version to version. The
// colours of the corners are multiplied onto the result further down, so the two parts are mixed by their shares of those.
const FRAGMENT = `vec3 editBase = diffuseColor.rgb, editAll = vec3(1.0);
#if defined(USE_COLOR) || defined(USE_COLOR_ALPHA)
  editAll = vColor.rgb;
#endif
diffuseColor.rgb = vec3(1.0);
#include <map_fragment>
vec3 editLit = min(vec3(min(${TOP}, dot(diffuseColor.rgb, ${LIGHT}) * vEditPaint.a)), 1.0 / max(editBase * vEditPaint.rgb, vec3(1e-4)));
diffuseColor.rgb = editBase * mix(diffuseColor.rgb, editLit, clamp(vEditPaint.rgb / max(editAll, vec3(1e-4)), 0.0, 1.0));`;

/** The shader of a copy, made by the game's own changes to it and `what`. */
function compile(clone: AnyMaterial, base: AnyMaterial, what: number): string[] {
  const shared = new Shared(base);
  clone.onBeforeCompile = (shader: any, renderer: any) => {
    const standard = new Set(Object.keys(shader.uniforms));
    base.onBeforeCompile(shader, renderer);
    shared.with(shader.uniforms, standard, renderer);
    if (!what || !/#include <color_vertex>/.test(shader.vertexShader)) return;
    shader.vertexShader = HEAD + shader.vertexShader.replace("#include <color_vertex>", VERTEX);
    shader.fragmentShader = "varying vec4 vEditPaint;\n" + shader.fragmentShader.replace("#include <map_fragment>", FRAGMENT);
  };
  clone.customProgramCacheKey = () => `${base.customProgramCacheKey()}|edit${what}`;
  copies.set(clone, shared);
  return ["onBeforeCompile", "customProgramCacheKey"];
}

const copies = new WeakMap<THREE.Material, Shared>();

/** Whether the game changes the shader of a material, and may keep what it has put in there. */
export const patched = (m: AnyMaterial) => m.onBeforeCompile !== undefined && m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile;

/** Whether code of the game's own draws with a material. It may read whatever a geometry holds. */
export const coded = (m: AnyMaterial) => patched(m) || !!m.isShaderMaterial || Object.keys(m).some(k => k.endsWith("Node") && m[k]);

/** A copy of a material whose shader the game changes. */
export function follow(clone: AnyMaterial, base: AnyMaterial): string[] { return copies.has(clone) ? [] : compile(clone, base, 0); }

/** Before a copy is drawn: the game may have its own material in use since. */
export function meet(clone: THREE.Material) { copies.get(clone)?.meet(); }

/** A game keeps the shader it gets to hear of last, and writes the time into it. There are two now, the game's and the
 *  copy's, so what the game has added to one is what the other one reads too. */
class Shared {
  private uniforms?: Uniforms;
  private added: string[] = [];
  private seen?: Uniforms;
  private renderer?: { properties?: { get(m: unknown): { uniforms?: Uniforms } } };
  private readonly base: AnyMaterial;
  constructor(base: AnyMaterial) { this.base = base; }

  with(uniforms: Uniforms, standard: Set<string>, renderer: Shared["renderer"]) {
    this.uniforms = uniforms;
    this.added = Object.keys(uniforms).filter(n => !standard.has(n));
    this.renderer = renderer;
    const own = this.own();
    // The game's values are the ones it has been writing until now.
    if (own) for (const n of this.added) join(uniforms[n], own[n]);
    this.seen = own;
  }

  meet() {
    if (!this.added.length) return;
    const own = this.own();
    if (own && own !== this.seen) for (const n of this.added) join(own[n], this.uniforms![n]);
    this.seen = own;
  }

  private own() { return this.renderer?.properties?.get(this.base).uniforms; }
}

/** Which uniform's value another one shows. */
const roots = new WeakMap<object, { value: unknown }>();
const root = (u: { value: unknown }): { value: unknown } => { const next = roots.get(u); return next ? root(next) : u; };

/** From now on a uniform is the same as another one. */
function join(from: { value: unknown } | undefined, to: { value: unknown } | undefined) {
  if (!from || !to || roots.has(from)) return;
  const at = root(to);
  if (at === from || !Object.getOwnPropertyDescriptor(from, "value")?.configurable) return;
  roots.set(from, at);
  Object.defineProperty(from, "value", { get: () => at.value, set: v => { at.value = v; }, enumerable: true, configurable: true });
}

// ------------------------------------------------------------------------------------------------ WebGPU

/** The colour of a material, as nodes. Absent: the game sets it with nodes of its own, or there are no nodes here. */
function colorNode(base: AnyMaterial, what: number, tints?: THREE.InstancedBufferAttribute): unknown {
  if (!what || !NODES || base.colorNode || base.fragmentNode || base.outputNode) return undefined;
  const { Fn, attribute, clamp, dot, instancedBufferAttribute, materialReference, max, min, mix, vec3, vec4, vertexColor } = TSL as any;
  const own = attribute(PAINT, "vec4"), weights = vec3(0.2126, 0.7152, 0.0722), colour = vec3(materialReference("color", "color")), least = vec3(1e-4);
  // Colours that the material leaves unread are no part of what is mixed. A game can keep other numbers there.
  const corners = Fn(({ material }: { material: AnyMaterial }) => material.vertexColors ? vertexColor().rgb : vec3(1))();
  let tint = vec3(1), lit: any = own.a, alpha: any = 1;
  if (what & PICTURE) {
    // By name: three.js uses one program for all materials that differ only in their picture.
    const picture = vec4(materialReference("map", "texture"));
    tint = picture.rgb;
    lit = lit.mul(dot(picture.rgb, weights));
    alpha = picture.a;
  }
  if (tints) { const of = vec3(instancedBufferAttribute(tints)); tint = tint.mul(of); lit = lit.mul(dot(of, weights)); }
  // three.js multiplies the colours of the corners onto this, so the two parts are mixed by their shares of those.
  const paint = min(vec3(min(lit, TOP)), vec3(1).div(max(colour.mul(own.rgb), least)));
  return vec4(colour.mul(mix(tint, paint, clamp(own.rgb.div(max(corners, least)), 0, 1))), alpha);
}
