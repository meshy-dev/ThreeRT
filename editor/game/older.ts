// What an older three.js has under another name, or not at all. Many games load r128 from a CDN. Nothing is added to the
// game's own three.js, because a game may ask it what it can do.
import * as THREE from "three/webgpu";

/** Why a game can't be edited at all, if its three.js is older than what the editor is tried with. */
export const tooOld = (revision = THREE.REVISION): string | undefined => Number.parseInt(revision) < 125 ? `This game can't be edited: its three.js is r${Number.parseInt(revision)}, and the editor needs r125 or newer.` : undefined;

/** WebGLRenderer says so itself since r137. Before that it is known by what it has: three/webgpu came later. */
export const isGL = (renderer: object): boolean => {
  const r = renderer as Record<string, unknown>;
  return !!r.isWebGLRenderer || !r.isRenderer && !r.isWebGPURenderer && typeof r.getContext === "function" && typeof r.render === "function" && !!r.capabilities;
};

/** What a whole number in a buffer stands for when the shader gets it as a share. */
const FULL: Record<string, number> = { Uint8Array: 255, Uint8ClampedArray: 255, Int8Array: 127, Uint16Array: 65535, Int16Array: 32767, Uint32Array: 4294967295, Int32Array: 2147483647 };
/** One number of a vertex as the shader gets it, like getComponent() of r159. Before that, getX() gave the bare number. */
export function numberAt(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, i: number, k: number): number {
  if (a.getComponent) return a.getComponent(i, k);
  const { data, offset } = a as THREE.InterleavedBufferAttribute, array = data ? data.array : a.array, v = array[data ? i * data.stride + offset + k : i * a.itemSize + k];
  return a.normalized && FULL[array.constructor.name] ? Math.max(-1, v / FULL[array.constructor.name]) : v;
}

type Posed = THREE.Mesh & { boneTransform?(i: number, to: THREE.Vector3): THREE.Vector3 };
/** Where a vertex is once bones have moved it, like getVertexPosition() of r151. Before r151 without the shape keys. */
export function pointOf(mesh: Posed, i: number, to: THREE.Vector3): THREE.Vector3 {
  if (mesh.getVertexPosition) return mesh.getVertexPosition(i, to);
  to.fromBufferAttribute(mesh.geometry.attributes.position, i);
  return (mesh as unknown as THREE.SkinnedMesh).isSkinnedMesh && mesh.boneTransform ? mesh.boneTransform(i, to) : to;
}
