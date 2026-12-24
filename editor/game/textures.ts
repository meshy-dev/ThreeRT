// Pictures that an edit brings along, as textures of the game's three.js.
import * as THREE from "three/webgpu";
import type { Part } from "../asset/model.ts";
import { pictureAt, SLOTS, type Picture, type Pictures, type Slot } from "../asset/pictures.ts";

/** The fields of a material that show each picture. */
export const FIELDS: Record<Slot, string[]> = { color: ["map"], shine: ["roughnessMap", "metalnessMap"], bumps: ["normalMap"], shade: ["aoMap"], glow: ["emissiveMap"] };

/** glTF's numbers for how a picture repeats and is made smaller and larger. */
const WRAP: Record<number, THREE.Wrapping> = { 33071: THREE.ClampToEdgeWrapping, 33648: THREE.MirroredRepeatWrapping, 10497: THREE.RepeatWrapping };
const FILTER: Record<number, THREE.TextureFilter> = {
  9728: THREE.NearestFilter, 9729: THREE.LinearFilter, 9984: THREE.NearestMipmapNearestFilter, 9985: THREE.LinearMipmapNearestFilter, 9986: THREE.NearestMipmapLinearFilter, 9987: THREE.LinearMipmapLinearFilter,
};
/** How many pictures are kept that nobody shows, so that undo has them at once. */
const KEPT = 12;

/** What textures share. Its class has another name in newer versions of three.js. */
type Image = THREE.Texture["source"] & { data: any };
interface Made { texture: THREE.Texture; source: Uint8Array; state: "coming" | "there" | "broken"; used: number }

export class Textures {
  private readonly made = new Map<string, Made>();
  private readonly ours = new WeakMap<THREE.Texture, Made>();
  /** One picture can have several uses. It is read, and kept by the graphics card, once. */
  private readonly sources = new Map<Uint8Array, { image: Image; ready: Promise<boolean> }>();
  private uses = 0;

  /** The texture for an edit's picture. Its image comes a moment later. */
  private get(from: string, slot: Slot): Made | undefined {
    const key = from + slot;
    let made = this.made.get(key);
    if (!made) {
      const picture = pictureAt(from, slot);
      if (!picture) return;
      const { image, ready } = this.read(picture), texture = textureOf(picture, slot);
      texture.source = image;
      this.made.set(key, made = { texture, source: picture.bytes, state: "coming", used: 0 });
      const it = made;
      this.ours.set(texture, it);
      void ready.then(good => { it.state = good ? "there" : "broken"; if (good) texture.needsUpdate = true; });
    }
    made.used = ++this.uses;
    return made;
  }

  private read({ bytes, type }: Picture) {
    let known = this.sources.get(bytes);
    if (!known) {
      const image = new THREE.Texture().source as Image;
      this.sources.set(bytes, known = { image, ready: decode(bytes, type).then(data => { image.data = data; image.needsUpdate = true; return true; }, () => false) });
    }
    return known;
  }

  /** Those of these pictures that are still on their way. */
  coming(pictures: Pictures | undefined): THREE.Texture[] {
    return Object.entries(pictures ?? {}).flatMap(([slot, from]) => { const made = from ? this.get(from, slot as Slot) : undefined; return made?.state === "coming" ? [made.texture] : []; });
  }

  /** Whether one of these has come, or won't. Undefined for a texture of the game's own. */
  settled(texture: THREE.Texture): boolean | undefined { const made = this.ours.get(texture); return made && made.state !== "coming"; }

  /** What a part's new pictures are on a material: its fields with a texture, or with null for one that is gone. */
  on(material: Record<string, any>, { look: { pictures: now = {} }, tangent }: Part, { look: { pictures: was = {} } }: Part): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [slot, from] of Object.entries(now) as [Slot, string | null][]) {
      if (from === was[slot]) continue;
      const made = from === null ? undefined : this.get(from, slot);
      if (from !== null && made?.state !== "there") continue;
      for (const field of FIELDS[slot]) out[field] = made?.texture ?? null;
      const like = material[FIELDS[slot][0]] as THREE.Texture | null | undefined, picture = from === null ? undefined : pictureAt(from, slot);
      // How sharp the game wants its pictures at a slant.
      if (made && like?.anisotropy) made.texture.anisotropy = Math.max(made.texture.anisotropy, like.anisotropy);
      // Without tangents three.js works them out from the picture, which stands on its head in glTF. GLTFLoader does the same.
      if (picture && slot === "bumps") { const n = picture.info.scale ?? 1; out.normalScale = new THREE.Vector2(n, tangent ? n : -n); }
      if (picture && slot === "shade") out.aoMapIntensity = picture.info.strength ?? 1;
    }
    return out;
  }

  /** Those that a browser or the host can't read, in words for the player. */
  broken(pictures: Pictures | undefined): string[] {
    return Object.entries(pictures ?? {}).flatMap(([slot, from]) => from && this.made.get(from + slot)?.state === "broken" ? [SLOTS[slot as Slot][1]] : []);
  }

  /** Frees what nobody shows and nobody has asked for lately. `live`: textures in use. */
  tidy(live: Set<unknown>) {
    const spare = [...this.made].filter(([, m]) => m.state !== "coming" && !live.has(m.texture)).sort((a, b) => a[1].used - b[1].used);
    for (const [key, { texture }] of spare.slice(0, Math.max(0, spare.length - KEPT))) { texture.dispose(); this.made.delete(key); }
    const used = new Set([...this.made.values()].map(m => m.source));
    for (const [bytes, { image }] of this.sources) if (!used.has(bytes)) { this.sources.delete(bytes); image.data?.close?.(); }
  }
}

/** As GLTFLoader makes one. */
function textureOf({ info, sampler }: Picture, slot: Slot): THREE.Texture {
  const t = new THREE.Texture(), shift = info.extensions?.KHR_texture_transform;
  t.flipY = false;
  t.name = SLOTS[slot][1];
  if (slot === "color" || slot === "glow") t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = WRAP[sampler.wrapS] ?? THREE.RepeatWrapping;
  t.wrapT = WRAP[sampler.wrapT] ?? THREE.RepeatWrapping;
  t.magFilter = (FILTER[sampler.magFilter] ?? THREE.LinearFilter) as THREE.MagnificationTextureFilter;
  t.minFilter = (FILTER[sampler.minFilter] ?? THREE.LinearMipmapLinearFilter) as THREE.MinificationTextureFilter;
  t.generateMipmaps = t.minFilter !== THREE.NearestFilter && t.minFilter !== THREE.LinearFilter;
  t.channel = shift?.texCoord ?? info.texCoord ?? 0;
  if (shift?.offset) t.offset.fromArray(shift.offset);
  if (shift?.rotation) t.rotation = shift.rotation;
  if (shift?.scale) t.repeat.fromArray(shift.scale);
  return t;
}

async function decode(bytes: Uint8Array, type: string): Promise<unknown> {
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type });
  return createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
}
