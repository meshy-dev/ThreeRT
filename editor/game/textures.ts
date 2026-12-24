// Pictures that an edit brings along, as textures of the game's three.js.
import * as THREE from "three/webgpu";
import { readGLB, type Glb } from "../asset/glb.ts";
import type { Part } from "../asset/model.ts";
import { infoOf, pictureAt, SLOTS, type Picture, type Pictures, type Slot } from "../asset/pictures.ts";

/** The fields of a material that show each picture. */
export const FIELDS: Record<Slot, string[]> = { color: ["map"], shine: ["roughnessMap", "metalnessMap"], bumps: ["normalMap"], shade: ["aoMap"], glow: ["emissiveMap"] };

/** glTF's numbers for how a picture repeats and is made smaller and larger. */
const WRAP: Record<number, THREE.Wrapping> = { 33071: THREE.ClampToEdgeWrapping, 33648: THREE.MirroredRepeatWrapping, 10497: THREE.RepeatWrapping };
const FILTER: Record<number, THREE.TextureFilter> = {
  9728: THREE.NearestFilter, 9729: THREE.LinearFilter, 9984: THREE.NearestMipmapNearestFilter, 9985: THREE.LinearMipmapNearestFilter, 9986: THREE.NearestMipmapLinearFilter, 9987: THREE.LinearMipmapLinearFilter,
};
/** How many pictures are kept that nobody shows, so that undo has them at once. */
const KEPT = 12;

/** What textures share. Its class has another name in newer versions of three.js, and before r138 there is none. */
type Image = THREE.Texture["source"] & { data: any };
/** A picture of an edit that has been asked for. `ready`: when it has come, or won't. */
export interface Read { state: "coming" | "there" | "broken"; ready: Promise<void>; data?: any; image?: Image }
interface Made { texture: THREE.Texture; read: Read; used: number }
/** A picture that the game shows, and how the asset's file uses it. */
interface Own { like: THREE.Texture; use: Use }
type Use = Pick<Picture, "info" | "sampler">;

export class Textures {
  private readonly made = new Map<string, Made>();
  /** One picture can have several uses. It is read, and kept by the graphics card, once. */
  private readonly reads = new Map<Uint8Array, Read>();
  private readonly files = new WeakMap<Uint8Array, Glb>();
  private uses = 0;

  /** Has these pictures read. */
  read(pictures: Pictures | undefined): Read[] {
    return Object.entries(pictures ?? {}).flatMap(([slot, from]) => { const picture = from ? pictureAt(from, slot as Slot) : undefined; return picture ? [this.reading(picture)] : []; });
  }

  private reading({ bytes, type }: Picture): Read {
    let read = this.reads.get(bytes);
    if (!read) {
      const it: Read = read = { state: "coming", ready: decode(bytes, type).then(data => { it.data = data; it.state = "there"; }, () => { it.state = "broken"; }) };
      this.reads.set(bytes, read);
    }
    return read;
  }

  /** The game's texture that a new one takes the place of. Where the asset's file has none, the one for the colour tells how
   *  the pictures lie on this part. */
  private own(material: Record<string, any>, part: Part, slot: Slot, file: Uint8Array): Own | undefined {
    let glb = this.files.get(file);
    if (!glb) this.files.set(file, glb = readGLB(file));
    const { materials, textures, samplers } = glb.json;
    for (const s of [slot, "color"] as const) {
      const info = infoOf(materials?.[part.material], s), like = material[FIELDS[s][0]];
      if (info && like?.isTexture) return { like, use: { info, sampler: samplers?.[textures?.[info.index]?.sampler ?? -1] ?? {} } };
    }
  }

  private texture(name: string, picture: Picture, slot: Slot, read: Read, own: Own | undefined, stays: boolean): THREE.Texture {
    stays &&= !!own && channelOf(own.use) === channelOf(picture);
    const key = [name, slot, own?.like.id, stays].join("/");
    let made = this.made.get(key);
    if (!made) {
      const texture = textureOf(picture, slot);
      if (read.image) texture.source = read.image; else { texture.image = read.data; read.image = texture.source as Image | undefined; }
      texture.needsUpdate = true;
      if (own) follow(texture, own.like, textureOf(own.use, slot), stays);
      this.made.set(key, made = { texture, read, used: 0 });
    }
    made.used = ++this.uses;
    return made.texture;
  }

  /** What a part's new pictures are on a material: its fields with a texture, or with null for one that is gone. `file`: the
   *  asset's own. `stays`: the vertices have the places on the picture that the game knows. */
  on(material: Record<string, any>, part: Part, { look: { pictures: was = {} } }: Part, file: Uint8Array, stays: boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {}, { look: { pictures: now = {} }, tangent } = part;
    for (const [slot, from] of Object.entries(now) as [Slot, string | null][]) {
      if (from === was[slot]) continue;
      const picture = from === null ? undefined : pictureAt(from, slot), read = picture && this.reading(picture);
      if (from !== null && read?.state !== "there") continue;
      const texture = picture ? this.texture(from!, picture, slot, read!, this.own(material, part, slot, file), stays) : null;
      for (const field of FIELDS[slot]) out[field] = texture;
      const like = material[FIELDS[slot][0]] as THREE.Texture | null | undefined;
      // How sharp the game wants its pictures at a slant.
      if (texture && like?.anisotropy) texture.anisotropy = Math.max(texture.anisotropy, like.anisotropy);
      // Without tangents three.js works them out from the picture, which stands on its head in glTF. GLTFLoader does the same.
      if (picture && slot === "bumps") { const n = picture.info.scale ?? 1; out.normalScale = new THREE.Vector2(n, tangent ? n : -n); }
      if (picture && slot === "shade") out.aoMapIntensity = picture.info.strength ?? 1;
    }
    return out;
  }

  /** Those that a browser or the host can't read, in words for the player. */
  broken(pictures: Pictures | undefined): string[] {
    return Object.entries(pictures ?? {}).flatMap(([slot, from]) => this.read({ [slot]: from }).some(r => r.state === "broken") ? [SLOTS[slot as Slot][1]] : []);
  }

  /** Frees what nobody shows and nobody has asked for lately. `live`: textures and pictures in use. */
  tidy(live: Set<unknown>) {
    const spare = [...this.made].filter(([, m]) => !live.has(m.texture)).sort((a, b) => a[1].used - b[1].used);
    for (const [key, { texture }] of spare.slice(0, Math.max(0, spare.length - KEPT))) { texture.dispose(); this.made.delete(key); }
    const used = new Set([...this.made.values()].map(m => m.read));
    for (const [bytes, read] of this.reads) if (read.state === "there" && !used.has(read) && !live.has(read)) { this.reads.delete(bytes); read.data?.close?.(); }
  }
}

const same = (a: any, b: any) => a === b || !!a?.equals?.(b);

/** Has a new texture go by what the game has changed on its own one, and goes on changing: how often it repeats, where it
 *  is, how sharp its dots are. `was`: how that one came from the file. */
function follow(texture: any, like: any, was: any, stays: boolean) {
  const sampled = ["magFilter", "minFilter", ...(stays ? ["wrapS", "wrapT"] : [])];
  for (const name of [...sampled, ...(stays ? ["offset", "repeat", "center", "rotation"] : [])]) {
    const own = texture[name];
    Object.defineProperty(texture, name, { get: () => same(like[name], was[name]) ? own : like[name], set: v => { like[name] = v; }, enumerable: true, configurable: true });
  }
  texture.generateMipmaps ||= like.generateMipmaps;
  if (stays && !like.matrixAutoUpdate) Object.assign(texture, { matrixAutoUpdate: false, matrix: like.matrix });
  // three.js looks at the filters and at how a picture goes on beyond its edges only when it has another version. One that
  // the game draws on has a new one all the time, and that is not about these.
  let { version } = texture, seen = like.version, used = sampled.map(n => texture[n]).join();
  Object.defineProperty(texture, "version", { get() {
    if (like.version !== seen) { seen = like.version; const now = sampled.map(n => texture[n]).join(); if (now !== used) { used = now; version++; } }
    return version;
  }, set: v => { version = v; }, enumerable: true, configurable: true });
}

/** Which of a part's lists of places on a picture it goes by. */
const channelOf = ({ info }: Use) => info.extensions?.KHR_texture_transform?.texCoord ?? info.texCoord ?? 0;

/** As GLTFLoader makes one. */
function textureOf({ info, sampler }: Use, slot: Slot): THREE.Texture {
  const t = new THREE.Texture(), shift = info.extensions?.KHR_texture_transform;
  t.flipY = false;
  t.name = SLOTS[slot][1];
  // Before r152 it has another name, and a number.
  if (slot === "color" || slot === "glow") if ("colorSpace" in t) t.colorSpace = THREE.SRGBColorSpace; else Object.assign(t, { encoding: 3001 });
  t.wrapS = WRAP[sampler.wrapS] ?? THREE.RepeatWrapping;
  t.wrapT = WRAP[sampler.wrapT] ?? THREE.RepeatWrapping;
  t.magFilter = (FILTER[sampler.magFilter] ?? THREE.LinearFilter) as THREE.MagnificationTextureFilter;
  t.minFilter = (FILTER[sampler.minFilter] ?? THREE.LinearMipmapLinearFilter) as THREE.MinificationTextureFilter;
  t.generateMipmaps = t.minFilter !== THREE.NearestFilter && t.minFilter !== THREE.LinearFilter;
  t.channel = channelOf({ info, sampler });
  if (shift?.offset) t.offset.fromArray(shift.offset);
  if (shift?.rotation) t.rotation = shift.rotation;
  if (shift?.scale) t.repeat.fromArray(shift.scale);
  return t;
}

async function decode(bytes: Uint8Array, type: string): Promise<unknown> {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
  return createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
}
