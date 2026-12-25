// The pictures on a material: where a file has them, and those that an edit has put in the place of the asset's own.
import { readGLB, type Glb, type GlbWriter, type GltfMaterial, type TextureInfo } from "./glb.ts";

/** What a picture is for, with glTF's name for it and one for people. */
export const SLOTS = {
  color: ["baseColorTexture", "colour"], shine: ["metallicRoughnessTexture", "shine and metal"], bumps: ["normalTexture", "bumps"],
  shade: ["occlusionTexture", "shade"], glow: ["emissiveTexture", "glow"],
} as const;
export type Slot = keyof typeof SLOTS;
export const slots = Object.keys(SLOTS) as Slot[];
/** The pictures that an edit has changed: `file/material` in edits/parts, or null for one that it has taken away. */
export type Pictures = Partial<Record<Slot, string | null>>;
/** `info`: how the material uses it. `sampler`: how it repeats and how it is made smaller, in glTF's numbers. */
export interface Picture { bytes: Uint8Array; type: string; info: TextureInfo; sampler: Record<string, number> }

const inside = (slot: Slot) => slot === "color" || slot === "shine";
export const infoOf = (m: GltfMaterial | undefined, slot: Slot) => ((inside(slot) ? m?.pbrMetallicRoughness : m) as Record<string, unknown> | undefined)?.[SLOTS[slot][0]] as TextureInfo | undefined;
function setInfo(m: GltfMaterial, slot: Slot, info?: TextureInfo) {
  const on = (inside(slot) ? m.pbrMetallicRoughness ??= {} : m) as Record<string, unknown>;
  if (info) on[SLOTS[slot][0]] = info; else delete on[SLOTS[slot][0]];
}

/** Kinds of pictures that a browser may not know have their number in an extension. */
const KINDS: Record<string, string> = { "image/webp": "EXT_texture_webp", "image/avif": "EXT_texture_avif" };

/** The bytes of each image that has been read: the same list each time, so that whoever decodes it can tell. */
const images = new WeakMap<object, Uint8Array>();

/** What a material in a file has in this place. Undefined: nothing. A string: why it can't be read. */
export function pictureIn(glb: Glb, material: number, slot: Slot): Picture | string | undefined {
  const { json } = glb, info = infoOf(json.materials?.[material], slot), texture = info && json.textures?.[info.index];
  if (!info) return;
  const image = json.images?.[Object.values(KINDS).map(k => texture?.extensions?.[k]?.source).find(n => n !== undefined) ?? texture?.source ?? -1];
  if (!image) return texture?.extensions?.KHR_texture_basisu ? "is compressed for graphics cards (KTX2)" : "is missing";
  let bytes = images.get(image), type = image.mimeType ?? image.uri?.match(/^data:([^;,]+)/)?.[1];
  if (bytes) { /* read before */ }
  else if (image.bufferView !== undefined) { const { byteOffset = 0, byteLength } = json.bufferViews![image.bufferView]; bytes = glb.bin.subarray(byteOffset, byteOffset + byteLength); }
  else if (image.uri?.startsWith("data:")) {
    const [head, data] = image.uri.split(",");
    if (head.endsWith(";base64")) bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
  }
  if (!bytes) return "is in a file of its own";
  images.set(image, bytes);
  return { bytes, type: type ?? (bytes[0] === 0xff ? "image/jpeg" : "image/png"), info, sampler: json.samplers?.[texture!.sampler ?? -1] ?? {} };
}

const files = new Map<string, Glb>();
/** The file in edits/parts of this name has been read. */
export function addPictures(name: string, glb: Glb) { files.set(name, glb); }
/** The picture that an edit has put in this place. */
export function pictureAt(from: string, slot: Slot): Picture | undefined {
  const [name, material] = from.split("/"), glb = files.get(name), found = glb && pictureIn(glb, +material, slot);
  return typeof found === "string" ? undefined : found;
}

/** What the material has in this place now: the edit's, or else the one in the asset's own file. */
export function pictureNow(source: Glb, material: number, changed: Pictures | undefined, slot: Slot): Picture | string | undefined {
  const own = changed?.[slot];
  return own === undefined ? pictureIn(source, material, slot) : own === null ? undefined : pictureAt(own, slot);
}

/** What a file has been given already: each picture is in there once, whatever it is used for. */
export class Given { readonly pictures: { bytes: Uint8Array; image: number }[] = []; readonly textures = new Map<string, number>(); }

/** Puts a picture on a material of a file, or takes the one there away. */
export function putPicture(w: GlbWriter, m: GltfMaterial, slot: Slot, picture: Picture | undefined, given: Given) {
  if (!picture) { setInfo(m, slot); return; }
  const { json } = w, { bytes, type, sampler, info } = picture, kind = KINDS[type], use = (name: string) => { if (!json.extensionsUsed?.includes(name)) (json.extensionsUsed ??= []).push(name); };
  let image = given.pictures.find(p => sameBytes(p.bytes, bytes))?.image;
  if (image === undefined) given.pictures.push({ bytes, image: image = w.addPicture(bytes, type) });
  const key = image + JSON.stringify(sampler);
  let index = given.textures.get(key);
  if (index === undefined) {
    const at = Object.keys(sampler).length ? { sampler: (json.samplers ??= []).push(sampler) - 1 } : {};
    if (kind) use(kind);
    given.textures.set(key, index = (json.textures ??= []).push(kind ? { ...at, extensions: { [kind]: { source: image } } } : { ...at, source: image }) - 1);
  }
  if (info.extensions?.KHR_texture_transform) use("KHR_texture_transform");
  setInfo(m, slot, { ...info, index });
}
/** Every picture in a file. */
export function allPictures(bytes: Uint8Array): Uint8Array[] {
  const glb = readGLB(bytes), out: Uint8Array[] = [];
  for (const i of (glb.json.materials ?? []).keys()) for (const slot of slots) { const p = pictureIn(glb, i, slot); if (p && typeof p !== "string" && !out.some(o => sameBytes(o, p.bytes))) out.push(p.bytes); }
  return out;
}

/** Whether two pictures are the same, byte by byte. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
