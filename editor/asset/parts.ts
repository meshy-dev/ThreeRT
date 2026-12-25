// Parts that were changed in another program. A step of an edit names a small file with them (edits/parts/), and they
// take the place of the asset's own. take.ts makes that file, once, on the developer's machine. The game and the builds
// only read it.
import { readGLB, type Glb } from "./glb.ts";
import { loadModel, type Look, type Part } from "./model.ts";
import { addPictures, slots, type Slot } from "./pictures.ts";

/** What has changed on one part. `shape`: its new surface, without the scale that an animated object has above its
 *  skeleton. `bones`: the names of the bones that its vertices go by. `look`: the material's numbers that are others now.
 *  `material`: the name of the one that it has, where the part has several. */
export interface Taken { part: string; primitive: number; material?: string; shape?: Part; bones?: string[]; look?: Partial<Look> }
/** The same as the file says it. `node`: the one that has the shape. `pictures`: the material that has each of them. */
export type Listed = Omit<Taken, "shape" | "look"> & { node?: number; look?: Omit<Partial<Look>, "pictures"> & { pictures?: Partial<Record<Slot, number | null>> } };

const listIn = ({ json }: Glb) => (json.asset as { extras?: { parts?: Listed[] } }).extras?.parts ?? [];
const WORDS: string[] = ["part", "primitive", "material", "node", "bones", "look", "color", "roughness", "metalness", "emissive", "glow", "textured", "shineTextured", "pictures", ...slots];
/** What a file says that is not known here, if anything. A newer ThreeRT wrote it, and without that its parts would be wrong. */
export const unknownIn = (bytes: Uint8Array) => listIn(readGLB(bytes)).flatMap(t => [t, t.look, t.look?.pictures]).flatMap(o => Object.keys(o ?? {})).find(k => !WORDS.includes(k));

// A file is named after what is in it, so one with a known name never has to be read again.
const known = new Map<string, Uint8Array | Taken[]>();
export const hasParts = (name: string) => known.has(name);
export function addParts(name: string, bytes: Uint8Array) { if (!known.has(name)) known.set(name, bytes); }

/** The parts in the file of this name, which addParts() has been given. */
export function partsIn(name: string): Taken[] {
  let parts = known.get(name) ?? [];
  if (parts instanceof Uint8Array) {
    const glb = readGLB(parts), { parts: shapes } = loadModel(glb), list = listIn(glb);
    addPictures(name, glb);
    known.set(name, parts = list.map(({ node, look, ...t }) => ({ ...t, shape: node === undefined ? undefined : shapes.find(s => s.node === node), ...(look ? { look: named(name, look) } : {}) })));
  }
  return parts;
}

/** Without pictures in the file there is no word of them here: those of the steps before stay. */
const named = (name: string, { pictures, ...look }: NonNullable<Listed["look"]>): Partial<Look> => pictures ? { ...look, pictures: Object.fromEntries(Object.entries(pictures).map(([slot, material]) => [slot, material === null ? null : `${name}/${material}`])) } : look;

/** A taken surface as a part of the asset can have it. The asset may have been exported again since, with its bones in
 *  another order. Undefined when one of them is gone. */
export function rehung({ shape, bones }: Taken, { skinned, hangs = [] }: Part): Part | undefined {
  if (!shape || !bones || !skinned || (bones.length === hangs.length && bones.every((name, i) => name === hangs[i].name))) return shape;
  const to = bones.map(name => hangs.findIndex(h => h.name === name)), { rest } = shape;
  let lost = false;
  const out = rest.map(r => {
    if (!r.name.startsWith("JOINTS_")) return r;
    const weights = rest.find(o => o.name === "WEIGHTS_" + r.name.slice(7))?.array;
    return { ...r, integer: hangs.length > 256 ? "u16" as const : r.integer, array: r.array.map((bone, i) => { if (!weights?.[i]) return 0; lost ||= !(to[bone] >= 0); return to[bone]; }) };
  });
  return lost ? undefined : { ...shape, rest: out };
}
