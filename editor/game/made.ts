// A source file for a mesh that the game builds in code, so that it can be edited like any other asset.
import * as THREE from "three/webgpu";
import { GlbWriter, readGLB, type Gltf } from "../asset/glb.ts";
import { numberAt } from "./older.ts";

const NAMES: Record<string, [string, string]> = {
  position: ["POSITION", "VEC3"], normal: ["NORMAL", "VEC3"], tangent: ["TANGENT", "VEC4"], color: ["COLOR_0", "VEC4"], uv: ["TEXCOORD_0", "VEC2"], uv1: ["TEXCOORD_1", "VEC2"],
};

/** A name without the number that games give to each of many: "post 3" and "post_12" are both a post. */
export const kindOf = (name: string) => name.replace(/[\s_.#:-]*\d+$/, "");

/** What to call an object: by its own name, or that of what it is in, or its shape. */
export function titleOf(mesh: THREE.Object3D): string {
  for (let o: THREE.Object3D | null = mesh; o && !(o as THREE.Scene).isScene; o = o.parent) if (kindOf(o.name)) return kindOf(o.name);
  const { material, geometry } = mesh as THREE.Mesh, own = Array.isArray(material) ? undefined : material?.name;
  return own || geometry?.type.replace(/(Buffer)?Geometry$/, "") || "Object";
}

/** Why a mesh can't become an asset, in words for the player. `reshaped`: the game has moved its vertices since it was
 *  first drawn. */
export function cannotSave(mesh: THREE.Mesh, reshaped = false): string | undefined {
  const g = mesh.geometry, position = g.getAttribute("position") as THREE.BufferAttribute | undefined;
  if (Array.isArray(mesh.material)) return "it has several materials on one mesh, which can't be edited yet";
  if ((mesh as unknown as THREE.BatchedMesh).isBatchedMesh) return "the game draws many shapes as one, which can't be edited yet";
  if (!position?.count || (mesh as unknown as { isSprite?: boolean }).isSprite) return "it has no ordinary surface";
  if (position.usage === THREE.DynamicDrawUsage || reshaped) return "the game reshapes it while it runs";
  if (g.drawRange.count !== Infinity) return "the game draws only some of its surface";
  if ((mesh as THREE.SkinnedMesh).isSkinnedMesh || Object.keys(g.morphAttributes).length) return "the game builds this moving shape in code, which can't be edited yet";
  if (position.count > 400000) return "it is too detailed to edit live";
}

/** `nth`: for a shape that comes out differently on every launch, which one of its kind it is. */
export function saveMesh(mesh: THREE.Mesh, nth?: number): Uint8Array {
  const g = mesh.geometry, m = mesh.material as THREE.MeshStandardMaterial, name = titleOf(mesh);
  const c = m.color ?? { r: 1, g: 1, b: 1 }, e = m.emissive ?? { r: 0, g: 0, b: 0 };
  const json = {
    asset: { version: "2.0", generator: "ThreeRT live edit" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name, mesh: 0, ...(nth ? { extras: { nth } } : {}) }],
    meshes: [{ name, primitives: [{ attributes: {} as Record<string, number>, material: 0 } as { attributes: Record<string, number>; material: number; indices?: number }] }],
    materials: [{ name: m.name || name, pbrMetallicRoughness: { baseColorFactor: [c.r, c.g, c.b, 1], roughnessFactor: m.roughness ?? 1, metallicFactor: m.metalness ?? 0 },
      emissiveFactor: [e.r, e.g, e.b] }],
  };
  const w = new GlbWriter({ json: json as unknown as Gltf, bin: new Uint8Array(0), extra: [] });
  const primitive = w.json.meshes![0].primitives[0];
  for (const [key, [semantic, type]] of Object.entries(NAMES)) {
    const a = g.getAttribute(key);
    // Colours that the material does not show are not the object's.
    if (!a || (key === "color" && !m.vertexColors)) continue;
    const size = key === "color" ? 4 : a.itemSize, out = new Float32Array(a.count * size).fill(1);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * size + k] = numberAt(a, i, k);
    primitive.attributes[semantic] = w.add(out, type, { target: 34962, bounds: key === "position" });
  }
  if (g.index) primitive.indices = w.add(g.attributes.position.count < 65535 ? Uint16Array.from(g.index.array) : Uint32Array.from(g.index.array), "SCALAR", { target: 34963 });
  return w.finish();
}

const read = new WeakMap<Uint8Array, { nth: number; corners: number; index: number; size: number[] } | undefined>();
/** What a saved shape by chance is known by, or undefined for one that is the same on every launch. */
export function nthOf(bytes: Uint8Array) {
  if (!read.has(bytes)) {
    const { json } = readGLB(bytes), nth = (json.nodes?.[0] as { extras?: { nth?: number } } | undefined)?.extras?.nth, p = json.meshes?.[0].primitives[0], at = p && json.accessors?.[p.attributes.POSITION];
    read.set(bytes, nth && at ? { nth, corners: at.count, index: p.indices === undefined ? 0 : json.accessors![p.indices].count, size: at.max!.map((v, i) => v - at.min![i]) } : undefined);
  }
  return read.get(bytes);
}

/** btoa() without its limit on call arguments. */
export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x6000) s += btoa(String.fromCharCode(...bytes.subarray(i, i + 0x6000)));
  return s;
}
/** Without Uint8Array.from(), which takes seconds for some large pictures. */
export function fromBase64(s: string): Uint8Array {
  const text = atob(s), out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}
