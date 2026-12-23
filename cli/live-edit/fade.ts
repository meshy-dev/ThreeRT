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

/** The vertex attribute: how much of the hue gives way, and what takes the picture's and the instances' light to 1. */
export const FADE = "editFade";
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

/** What takes the picture's light to 1, on average where the paint is. `ready`: the picture is there. */
export function pictureGain(map: THREE.Texture, uv: ArrayLike<number> | undefined, fade: Float32Array): { gain: number; ready: boolean } {
  const { data, width, height, most } = readPixels(map), at = new THREE.Vector2();
  if (!data || !uv || uv.length !== fade.length * 2) return { gain: 1 / USUAL, ready: !!width };
  if (map.matrixAutoUpdate) map.updateMatrix();
  const decode = map.colorSpace === THREE.SRGBColorSpace ? linear : (v: number) => v, place = (v: number, size: number) => Math.min(size - 1, Math.floor((v - Math.floor(v)) * size));
  let sum = 0, weight = 0;
  for (let i = 0, step = Math.max(1, Math.floor(fade.length / 4000)); i < fade.length; i += step) if (fade[i] > 0) {
    at.set(uv[i * 2], uv[i * 2 + 1]).applyMatrix3(map.matrix);
    const o = (place(map.flipY ? 1 - at.y : at.y, height) * width + place(at.x, width)) * 4, w = fade[i] * data[o + 3] / most;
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
 *  their mesh wears. Returns the fields that are its own from then on. */
export function fadeIn(clone: AnyMaterial, base: AnyMaterial, what: number, tints?: THREE.InstancedBufferAttribute): string[] {
  const code = compile(clone, base, what), nodes = colorNode(base, what, tints);
  if (nodes) clone.colorNode = nodes;
  return nodes ? [...code, "colorNode"] : code;
}

// ------------------------------------------------------------------------------------------------ WebGL

const HEAD = `attribute vec3 ${FADE};\nvarying vec2 vEditFade;\n`;
const LIGHT = "vec3(0.2126, 0.7152, 0.0722)";
// The colour of an instance goes by another name for the few lines that read it.
const VERTEX = `vEditFade = ${FADE}.xy;
#ifdef USE_INSTANCING_COLOR
  vec3 editOwn = instanceColor.rgb;
  vec3 editTint = mix(editOwn, vec3(min(${TOP}, dot(editOwn, ${LIGHT}) * ${FADE}.z)), ${FADE}.x);
  #define instanceColor editTint
#endif
#include <color_vertex>
#ifdef USE_INSTANCING_COLOR
  #undef instanceColor
#endif`;
const FRAGMENT = `vec3 editPaint = diffuseColor.rgb;
#include <map_fragment>
#ifdef USE_MAP
  diffuseColor.rgb = editPaint * mix(sampledDiffuseColor.rgb, vec3(min(${TOP}, dot(sampledDiffuseColor.rgb, ${LIGHT}) * vEditFade.y)), vEditFade.x);
#endif`;
const LAST = `#include <color_fragment>
diffuseColor.rgb = mix(diffuseColor.rgb, min(diffuseColor.rgb, vec3(1.0)), vEditFade.x);`;

/** The shader of a copy, made by the game's own changes to it and `what`. */
function compile(clone: AnyMaterial, base: AnyMaterial, what: number): string[] {
  const shared = new Shared(base);
  clone.onBeforeCompile = (shader: any, renderer: any) => {
    const standard = new Set(Object.keys(shader.uniforms));
    base.onBeforeCompile(shader, renderer);
    shared.with(shader.uniforms, standard, renderer);
    if (!what || !/#include <color_vertex>/.test(shader.vertexShader)) return;
    // Before r140 the picture's colour has another name, or none.
    const picture = shader.fragmentShader.includes("#include <map_fragment>") && Number.parseInt(THREE.REVISION) >= 140;
    shader.vertexShader = HEAD + shader.vertexShader.replace("#include <color_vertex>", VERTEX);
    shader.fragmentShader = "varying vec2 vEditFade;\n" + (picture ? shader.fragmentShader.replace("#include <map_fragment>", FRAGMENT) : shader.fragmentShader).replace("#include <color_fragment>", LAST);
  };
  clone.customProgramCacheKey = () => `${base.customProgramCacheKey()}|edit${what}`;
  copies.set(clone, shared);
  return ["onBeforeCompile", "customProgramCacheKey"];
}

const copies = new WeakMap<THREE.Material, Shared>();

/** Whether the game changes the shader of a material, and may keep what it has put in there. */
export const patched = (m: AnyMaterial) => m.onBeforeCompile !== undefined && m.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile;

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
  private renderer?: { properties?: { has(m: unknown): boolean; get(m: unknown): { uniforms?: Uniforms } } };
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

  private own() { return this.renderer?.properties?.has(this.base) ? this.renderer.properties.get(this.base).uniforms : undefined; }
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
  const { attribute, clamp, dot, float, instanceColor, instancedBufferAttribute, materialReference, max, min, mix, vec3, vec4 } = TSL as any;
  const fade = attribute(FADE, "vec3"), weights = vec3(0.2126, 0.7152, 0.0722), lit = (c: any, by: any) => vec3(min(float(TOP), dot(c, weights).mul(by)));
  let paint = vec3(materialReference("color", "color")), alpha: any = float(1);
  if (what & PICTURE) {
    // By name: three.js uses one program for all materials that differ only in their picture.
    const picture = vec4(materialReference("map", "texture"));
    paint = paint.mul(mix(picture.rgb, lit(picture.rgb, fade.y), fade.x));
    alpha = picture.a;
  }
  // three.js multiplies the instance's colour onto this afterwards. Rays can't see the variable that it has for it.
  const own = tints ? vec3(instancedBufferAttribute(tints)) : instanceColor;
  if (what & INSTANCES) paint = paint.mul(mix(vec3(1), lit(own, fade.z).div(max(own, vec3(1e-3))), fade.x));
  else paint = mix(paint, clamp(paint, 0, 1), fade.x);
  return vec4(paint, alpha);
}
