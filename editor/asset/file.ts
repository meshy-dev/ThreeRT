// What is in edits/<asset>.json, format 1. The folder is committed with the game, so a file lives longer than the ThreeRT
// that wrote it. Whatever reads one goes through readEdits(), which takes all of it or refuses it with the reason.
//
//   format    1
//   asset     its path in the project, or code: and a name for a mesh that the game builds
//   source    the SHA-256 of the asset's own file at the first edit
//   copies    for edits of single copies: what tells each copy from the others at the next start
//   current   the version in force, 0 for the source as it is
//   versions  every list of steps so far, each with all its values
//
// What is new here needs no new number: an older ThreeRT refuses the file and names what it doesn't know. Format 2 is for
// a change of what something here means. In ops.ts a range may get wider and never narrower, and no operation, choice or
// place (`where`) may go or get another name. All values of an operation are in the file. Where an older one lacks a value
// that was added later, readEdits() fills in what ops.ts says it was `before`. Any other that is missing is an error.
import type { Vec3 } from "./model.ts";
import { OPERATIONS } from "./ops.ts";
import { allowed, fits, type Slider, type Step, type Thing } from "./plan.ts";

export const FORMAT = 1;
export interface Version { id: number; by: "note" | "slider" | "cli"; note?: string; steps: Step[]; sliders: Slider[] }
/** What a copy is known by when the game's code has changed and its number is another one's. All of it is about the copy's
 *  first mesh, from the first edit that the file knows it from, and stays as it is. Only `shared` can come later. */
export interface CopyFacts {
  /** Which way is up in the asset's own space, if that is not y. */
  up?: Vec3;
  /** Where the middle of its box was in the world. */
  at?: Vec3;
  /** How large the mesh is in the world without any edit, along its own axes, so that turning it changes nothing. */
  size?: Vec3;
  /** Others started from the same place while it was there, as from a gate. They are told apart by their order. */
  shared?: true;
  /** The game asked for a random number while it built it, so at the next start it can stand anywhere. */
  chance?: true;
  /** Which set of copies it came with, from 1. A new one begins when a copy comes and none of those before is there. */
  level?: number;
}
export interface EditsFile { format: typeof FORMAT; asset: string; source: string; copies?: Record<string, CopyFacts>; current: number; versions: Version[] }

/** Whether a key names something in the project: a path with no way out of it, or a mesh that the game builds. */
export const inProject = (key: string) => key.startsWith("code:") ? key !== "code:" : !!key && !/^([\\/]|[a-z]:)/i.test(key) && !key.split(/[\\/]/).includes("..");

type Check = (value: unknown, at: string) => void;
const wrong = (at: string, value: unknown, needs: string) => new Error(value === undefined ? `${at} is missing` : `${at} is ${JSON.stringify(value).slice(0, 80)} and has to be ${needs}`);
const is = (fits: (value: unknown) => boolean, needs: string): Check => (value, at) => { if (!fits(value)) throw wrong(at, value, needs); };
const real = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const whole = (least: number) => is(v => Number.isSafeInteger(v) && (v as number) >= least, `a whole number from ${least} up`);
const text = is(v => typeof v === "string", "a text"), hash = is(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v), "a SHA-256"), name = is(v => typeof v === "string" && v !== "", "a name");
const numbers = (n: number) => is(v => Array.isArray(v) && v.length === n && v.every(real), `${n} numbers`), vec3 = numbers(3);
const yes = is(v => v === true, "true, or left out"), way = is(v => Array.isArray(v) && v.length === 3 && v.every(real) && v.some(n => n), "3 numbers that are not all 0");
const share = is(v => real(v) && v >= 0 && v <= 1, "from 0 to 1");
const list = (each: Check): Check => (value, at) => { if (!Array.isArray(value)) throw wrong(at, value, "a list"); value.forEach((v, i) => each(v, `${at}[${i}]`)); };
function entries(value: unknown, at: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw wrong(at, value, "an object");
  return Object.entries(value);
}
const byName = (each: Check): Check => (value, at) => { for (const [k, v] of entries(value, at)) each(v, `${at}[${JSON.stringify(k)}]`); };
const object = (must: Record<string, Check>, may: Record<string, Check> = {}): Check => (value, at) => {
  const all = entries(value, at), under = (k: string) => at === WHOLE ? k : `${at}.${k}`;
  for (const [k] of all) if (!Object.hasOwn(must, k) && !Object.hasOwn(may, k)) throw new Error(`this ThreeRT does not know ${under(k)}`);
  for (const [k, check] of Object.entries(must)) check((value as Record<string, unknown>)[k], under(k));
  for (const [k, v] of all) if (Object.hasOwn(may, k)) may[k](v, under(k));
};
const WHOLE = "the file";

const THING_FIELDS = object({ part: name, up: whole(0), about: vec3 }, { name, what: name, meshes: whole(1), size: vec3, own: vec3, frame: numbers(4), nth: whole(0), of: whole(1), at: vec3, others: list(vec3) });
const THING: Check = (value, at) => {
  THING_FIELDS(value, at);
  const { nth, of, at: place, others } = value as Thing, all = [nth, of, place, others];
  if (all.every(v => v === undefined)) return;
  if (all.includes(undefined)) throw new Error(`${at} is one of many instances, which needs nth, of, at and others`);
  if (nth! >= of!) throw new Error(`${at}.nth is ${nth} and has to be less than of, which is ${of}`);
  if (others!.length !== 2) throw wrong(`${at}.others`, others, "2 places");
};
const STEP = object({ id: name, op: name, values: byName(() => {}), seed: whole(0), up: way },
  { part: name, where: name, above: share, below: share, file: is(v => /^[0-9a-f]{16}$/.test(String(v)), "the name of a file in edits/parts"), on: list(name), except: list(name), within: list(name), ups: byName(way), at: vec3, facing: way, right: way, away: way, thing: THING });
const step: Check = (value, at) => {
  STEP(value, at);
  const s = value as Step, spec = Object.hasOwn(OPERATIONS, s.op) ? OPERATIONS[s.op] : undefined;
  if (!spec) throw new Error(`this ThreeRT has no operation ${JSON.stringify(s.op)} (${at}.op)`);
  for (const [k, { before }] of Object.entries(spec.params)) if (before !== undefined && !Object.hasOwn(s.values, k)) s.values[k] = before;
  object(Object.fromEntries(Object.entries(spec.params).map(([k, p]) => [k, is(v => fits(p, v), allowed(p))])))(s.values, at + ".values");
  // Only an implicit whole-object target can be replayed without choosing a place on the user's behalf.
  is(v => v === undefined ? spec.where[0] === "all" : spec.where.includes(v as never), spec.where.join(" or "))(s.where, at + ".where");
  if (s.where === "click") { vec3(s.at, at + ".at"); way(s.facing, at + ".facing"); }
  if ((s.above ?? 0) >= (s.below ?? 1)) throw new Error(`${at}.above is ${s.above ?? 0} and has to be less than below, which is ${s.below ?? 1}`);
  if (spec.file) name(s.file, at + ".file");
  for (const [k, may] of [["file", spec.file], ["thing", spec.scene], ["part", !spec.scene], ["above", !spec.whole && !spec.file], ["below", !spec.whole && !spec.file]] as const) if (s[k] !== undefined && !may) throw new Error(`${at}.${k} is there, and ${s.op} has none`);
};
const FILE = object({ format: whole(1), asset: is(v => typeof v === "string" && inProject(v), "a path in the project"), source: hash, current: whole(0),
  versions: list(object({ id: whole(1), by: is(v => ["note", "slider", "cli"].includes(v as string), "note, slider or cli"), steps: list(step), sliders: list(object({ step: name, param: name, label: text }, { mid: is(real, "a number") })) }, { note: text })) },
  { copies: byName(object({}, { up: way, at: vec3, size: vec3, shared: yes, chance: yes, level: whole(1) })) });

/** Reads a file of the edits folder. `file`: its name, for the message when that can't be done. */
export function readEdits(json: string, file: string): EditsFile {
  try {
    // Some editors on Windows put a mark before the text.
    const edits = JSON.parse(json.replace(/^\uFEFF/, "")) as EditsFile, format = edits?.format as unknown;
    if (format === undefined && Array.isArray(edits?.versions)) throw new Error("it has no format number");
    if (Number.isInteger(format) && (format as number) > FORMAT) throw new Error(`it has format ${format}, and this ThreeRT reads format ${FORMAT}`);
    FILE(edits, WHOLE);
    const { versions, current } = edits, ids = versions.map(v => v.id);
    // Git can put two people's edits together like this without a conflict.
    if (ids.some((id, i) => i && id <= ids[i - 1])) throw new Error(`its versions have the numbers ${ids.join(", ")}, and each has to be higher than the one before. After a merge, give the later ones new numbers, and put the last one into current`);
    if (current && !ids.includes(current)) throw new Error(`current is ${current}, and it has no such version, only ${ids.join(", ") || "the source, 0"}`);
    for (const { id, steps, sliders } of versions) {
      for (const [i, s] of steps.entries()) if (steps.findIndex(o => o.id === s.id) < i) throw new Error(`version ${id} has two steps called ${s.id}`);
      for (const { step: of, param } of sliders) {
        const op = steps.find(s => s.id === of)?.op;
        if (!op || !Object.hasOwn(OPERATIONS[op].params, param) || OPERATIONS[op].params[param].kind !== "number") throw new Error(`version ${id} has a slider for ${of}.${param}, and no such number`);
      }
    }
    return edits;
  } catch (e) {
    throw new Error(`edits/${file} can't be read: ${(e as Error).message.replace(/\s+/g, " ")}. Nothing was changed. If a newer ThreeRT wrote it, update this one. Otherwise put it right, or bring an older one back. Without the file, its asset starts from the source again.`);
  }
}

/** The text of a file, with each step on a line of its own, so that a change is easy to see in git. */
export const writeEdits = ({ format, asset, source, copies, current, versions }: EditsFile) => lines({ format, asset, source, copies, current, versions }) + "\n";
function lines(value: unknown, start = "\n"): string {
  const flat = JSON.stringify(value);
  if (start !== "\n" && flat.length <= 240 && !(Array.isArray(value) && value.some(v => v && typeof v === "object"))) return flat;
  const next = start + " ", inside = Array.isArray(value) ? value.map(v => lines(v, next)) : Object.entries(value as object).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}: ${lines(v, next)}`);
  return Array.isArray(value) ? `[${next}${inside.join("," + next)}${start}]` : value && typeof value === "object" ? `{${next}${inside.join("," + next)}${start}}` : flat;
}
