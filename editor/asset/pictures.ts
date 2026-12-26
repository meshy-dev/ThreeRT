// The picture that gives a material its colour: where a file has it, and how another one takes its place.
import type { Glb, Gltf, GltfMaterial, TextureInfo } from "./glb.ts";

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
  // Of a picture and one in its place for programs that don't know its kind, the second: a finished file needs no more
  // than the asset did.
  const image = json.images?.[texture?.source ?? Object.values(KINDS).map(k => texture?.extensions?.[k]?.source).find(n => n !== undefined) ?? -1];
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

/** Gives a material another image of the file as its colour picture, used as the one there. */
export function putPicture(json: Gltf, m: GltfMaterial, image: number, type: string) {
  const pbr = m.pbrMetallicRoughness!, info = pbr.baseColorTexture!, { sampler } = json.textures![info.index], kind = KINDS[type];
  if (kind && !json.extensionsUsed?.includes(kind)) (json.extensionsUsed ??= []).push(kind);
  const texture = { ...(sampler === undefined ? {} : { sampler }), ...(kind ? { extensions: { [kind]: { source: image } } } : { source: image }) };
  pbr.baseColorTexture = { ...info, index: json.textures!.push(texture) - 1 };
}
