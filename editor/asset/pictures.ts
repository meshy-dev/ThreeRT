// The picture that gives a material its colour: where a file has it, and how another one takes its place.
import type { Glb, GlbWriter, GltfMaterial, TextureInfo } from "./glb.ts";

/** `info`: how the material uses it. `sampler`: how it repeats and how it is made smaller, in glTF's numbers. */
export interface Picture { bytes: Uint8Array; type: string; info: TextureInfo; sampler: Record<string, number> }

/** Kinds of pictures that a browser may not know have their number in an extension. */
const KINDS: Record<string, string> = { "image/webp": "EXT_texture_webp", "image/avif": "EXT_texture_avif" };

/** The bytes of each image that has been read: the same list each time, so that whoever decodes it can tell. */
const images = new WeakMap<object, Uint8Array>();

/** The colour picture of a material in a file. Undefined: it has none. A string: why it can't be read. */
export function pictureIn(glb: Glb, material: number): Picture | string | undefined {
  const { json } = glb, info = json.materials?.[material]?.pbrMetallicRoughness?.baseColorTexture, texture = info && json.textures?.[info.index];
  if (!info) return;
  const image = json.images?.[Object.values(KINDS).map(k => texture?.extensions?.[k]?.source).find(n => n !== undefined) ?? texture?.source ?? -1];
  if (!image) return texture?.extensions?.KHR_texture_basisu ? "is compressed for graphics cards (KTX2)" : "is missing";
  let bytes = images.get(image);
  if (bytes) { /* read before */ }
  else if (image.bufferView !== undefined) { const { byteOffset = 0, byteLength } = json.bufferViews![image.bufferView]; bytes = glb.bin.subarray(byteOffset, byteOffset + byteLength); }
  else if (image.uri?.startsWith("data:")) {
    const [head, data] = image.uri.split(",");
    if (head.endsWith(";base64")) bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  }
  if (!bytes) return "is in a file of its own";
  images.set(image, bytes);
  const type = image.mimeType ?? image.uri?.match(/^data:([^;,]+)/)?.[1] ?? (bytes[0] === 0xff ? "image/jpeg" : "image/png");
  return { bytes, type, info, sampler: json.samplers?.[texture!.sampler ?? -1] ?? {} };
}

/** Gives a material another colour picture, used as the one there. `given`: those that this file has got already, so that
 *  each is in it once. */
export function putPicture(w: GlbWriter, m: GltfMaterial, bytes: Uint8Array, type: string, given: { bytes: Uint8Array; image: number }[]) {
  const { json } = w, pbr = m.pbrMetallicRoughness!, info = pbr.baseColorTexture!, { sampler } = json.textures![info.index], kind = KINDS[type];
  let image = given.find(p => sameBytes(p.bytes, bytes))?.image;
  if (image === undefined) given.push({ bytes, image: image = w.addPicture(bytes, type) });
  if (kind && !json.extensionsUsed?.includes(kind)) (json.extensionsUsed ??= []).push(kind);
  const texture = { ...(sampler === undefined ? {} : { sampler }), ...(kind ? { extensions: { [kind]: { source: image } } } : { source: image }) };
  pbr.baseColorTexture = { ...info, index: json.textures!.push(texture) - 1 };
}

/** Whether two pictures are the same, byte by byte. */
export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
