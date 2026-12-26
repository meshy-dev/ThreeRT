// Where edits live in a game project.
//
//   edits/<asset>.json         the versions of one asset's operation list, tracked by git. A path with more in it than
//                              plain letters, digits, _ and . has a hash at the end, so that no two share a file
//   edits/map.json             which copies of an asset the game shows, and which way up they stand
//   edits/made/<asset>.glb     the source of a mesh that the game builds in code, saved on its first edit
//   edits/parts/<hash>.glb     parts that were changed in another program, named by the steps that put them there
//   .threert/edit/<asset>-*.glb  generated files, ignored by git
//   .threert/edit/given.json     what the export command has written for other programs
//
// A source file is never changed. Undo moves back through the versions; a new edit drops the ones undone before it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadModel, saveModel, type Model, type Vec3 } from "./model.ts";
import { applies, applyPlan, evaluate, measureChange, plainIn, shapes, slidersFor, variant, withParts, type Place, type Plan, type Result, type Slider, type Step } from "./plan.ts";
import { OPERATIONS, type NumberParam } from "./ops.ts";
import { addParts, hasParts } from "./parts.ts";
import { allPictures } from "./pictures.ts";
import { takeParts } from "./take.ts";

export interface Version { id: number; by: "note" | "slider" | "cli"; note?: string; steps: Step[]; sliders: Slider[] }
interface File { asset: string; source: string; current: number; versions: Version[] }
export interface CopyInfo { id: string; up: Vec3 }
type AssetMap = Record<string, { name: string; copies: CopyInfo[] }>;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const slashes = (path: string) => path.split(sep).join("/");
/** One spelling for a name: an "ä" on the disk can also be an "a" and two dots, which looks the same. */
const spelled = (name: string) => name.normalize("NFC");
/** A key as a file name. Whatever a file name can't say goes into a hash, so no two assets share one. "map" is taken. */
const fileName = (key: string) => {
  const name = key.replace(/\.glb$/i, "").replace(/[^\w.]+/g, "-").replace(/^-+|-+$/g, "") || "asset";
  return /^[\w./]+\.glb$/.test(key) && name !== "map" ? name : `${name}-${sha(new TextEncoder().encode(key)).slice(0, 8)}`;
};

const unreadable = (file: string, e: unknown, after = "Its asset then starts from the source again.") =>
  new Error(`edits/${file} can't be read: ${(e as Error).message.replace(/\s+/g, " ")}. Put it right, or delete it. ${after}`);

function expectVersion(file: File, version?: number) {
  if (version !== undefined && file.current !== version) throw new Error(`${file.asset} is at version ${file.current}, not ${version}. Nothing was changed. Look at threert edit show ${file.asset} and try again.`);
}

/** The step whose number is meant. Throws unless it is there and may have this value. */
function numberOf(steps: Step[], id: string, param: string, value: number): Step {
  const s = steps.find(x => x.id === id), numbers = (t: Step) => Object.entries(OPERATIONS[t.op].params).filter(([, q]) => q.kind === "number").map(([k]) => k);
  const example = (t: Step | undefined, name = t && numbers(t)[0]) => name ? ` For example ${t!.id}.${name} ${t!.values[name]}.` : "";
  if (!s) throw new Error(`There is no step ${id}. Steps: ${steps.map(x => x.id).join(", ") || "none"}.${example(steps.find(t => numbers(t).length))}`);
  const p = OPERATIONS[s.op].params[param];
  if (p?.kind !== "number") throw new Error(`${s.op} has no number called ${param}. Numbers: ${numbers(s).join(", ") || "none"}.${example(s)}`);
  if (!(value >= p.min && value <= p.max)) throw new Error(`${param} is ${value}. Allowed: ${p.min} to ${p.max} (${p.unit}). For example ${id}.${param} ${Number.isFinite(value) ? Math.min(p.max, Math.max(p.min, value)) : p.default}.`);
  return s;
}

/** Tells one writing of a file from the next. Renaming keeps it. */
export const stamp = (path: string) => { const s = statSync(path); return `${s.mtimeMs} ${s.ino}`; };

/** Writes a file completely or not at all, so a reader never sees half of it. */
export function writeWhole(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.${process.pid}.tmp`;
  writeFileSync(part, data);
  renameSync(part, path);
}

/** Runs `f` while no other process does. It takes a moment only, so a lock that is seconds old was left by a crash. */
function alone<T>(lock: string, f: () => T): T {
  for (;;) try { writeFileSync(lock, "", { flag: "wx" }); break; } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
    if (since !== undefined && Date.now() - since > 5000) rmSync(lock, { force: true });
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
  }
  try { return f(); } finally { rmSync(lock, { force: true }); }
}

export class Store {
  readonly project: string;
  private readonly models = new Map<string, { hash: string; bytes: Uint8Array; model: Model }>();
  constructor(project: string) { this.project = resolve(project); }

  get folder() { return join(this.project, "edits"); }
  /** Where an asset's list is. One that was saved under another spelling of the name stays there. */
  file(key: string) {
    const path = join(this.folder, fileName(key) + ".json");
    if (key === key.normalize("NFD") || existsSync(path) || !existsSync(this.folder)) return path;
    const older = readdirSync(this.folder).find(f => { try { return f.endsWith(".json") && this.keyOf(f) === key; } catch { return f === fileName(key.normalize("NFD")) + ".json"; } });
    return older ? join(this.folder, older) : path;
  }
  private madeFile(key: string) { return join(this.folder, "made", fileName(key) + ".glb"); }

  /** The assets with edits, and what is wrong with the files that can't be read. */
  edited(): { keys: string[]; problems: { file: string; message: string }[] } {
    const keys: string[] = [], problems: { file: string; message: string }[] = [];
    const attempt = (file: string, read: () => void) => { try { read(); } catch (e) { problems.push({ file, message: (e as Error).message }); } };
    if (existsSync(this.folder)) for (const f of readdirSync(this.folder)) if (f.endsWith(".json")) attempt(f, f === "map.json" ? () => this.map() : () => keys.push(this.keyOf(f)));
    return { keys: [...new Set(keys)], problems };
  }
  keys(): string[] { return this.edited().keys; }

  /** The asset whose edits are in this file of the edits folder. */
  keyOf(file: string): string {
    const { asset } = this.parse(readFileSync(join(this.folder, file), "utf8"), file);
    if (fileName(asset) + ".json" !== file) throw new Error(`edits/${file} holds the edits of ${asset}, which belong in edits/${fileName(asset)}.json`);
    return spelled(asset);
  }

  /** The key of an asset named on a command line: its path, or its file's name when only one asset has it. */
  resolveKey(name: string, assets = "assets"): string {
    const path = resolve(this.project, name), glbs = this.glbs(assets), local = spelled(slashes(relative(this.project, path)));
    if (/\.glb$/i.test(name) && existsSync(path)) {
      // One file has one key, however it was typed: its place among the project's assets, also when a link leads there.
      // The native call also gives the upper and lower case it has on disk.
      if (glbs.includes(local)) return local;
      const file = realpathSync.native(path), key = spelled(slashes(relative(realpathSync.native(this.project), file)));
      const linked = glbs.includes(key) ? key : glbs.find(k => this.hasSource(k) && realpathSync.native(this.sourcePath(k)) === file);
      if (linked) return linked;
      if (/^\.\.(\/|$)/.test(key) || isAbsolute(key)) throw new Error(`${name} is not in the project ${this.project}. Copy it into the project, or name its own project with --project.`);
      return key;
    }
    const { keys, problems } = this.edited(), all = [...new Set([...keys, ...glbs])], short = spelled(name).replace(/\.glb$/i, "");
    const found = all.filter(k => k === local || k === name || k.replace(/^.*\//, "").replace(/\.glb$/i, "") === short || fileName(k) === name);
    if (found.length === 1) return found[0];
    throw new Error(found.length ? `${name} could be ${found.join(" or ")}. Give the whole path.` : [`There is no asset ${name}. Known: ${all.join(", ") || "none"}.`, ...problems.map(p => p.message)].join("\n"));
  }

  glbs(assets = "assets"): string[] {
    const root = join(this.project, assets);
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true, encoding: "utf8" }).filter(f => /\.glb$/i.test(f)).map(f => spelled(slashes(relative(this.project, join(root, f))))).sort();
  }

  saveMade(key: string, glb: Uint8Array) { if (!existsSync(this.madeFile(key))) writeWhole(this.madeFile(key), glb); }

  private sourcePath(key: string) {
    const path = key.startsWith("code:") ? this.madeFile(key) : join(this.project, key);
    if (key === key.normalize("NFD") || existsSync(path)) return path;
    // A disk that tells spellings apart has another one.
    return key.split("/").reduce((dir, name) => join(dir, (existsSync(dir) && readdirSync(dir).find(f => spelled(f) === name)) || name), this.project);
  }

  hasSource(key: string) { return existsSync(this.sourcePath(key)); }

  private partsFile(name: string) { return join(this.folder, "parts", name + ".glb"); }

  /** The files that these steps take parts from, by their names. One that is not there or was changed gets a line in
   *  `lost`. Without such a list this throws. */
  parts(steps: Step[], lost?: string[]): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const { id, file } of steps) if (file && !out.has(file)) {
      const path = this.partsFile(file), bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
      if (bytes && sha(bytes).slice(0, 16) === file) { out.set(file, bytes); continue; }
      const message = `edits/parts/${file}.glb ${bytes ? "is not what it was" : "is not there"}, and ${id} takes its parts from it. Bring it back, or take that step out.`;
      if (!lost) throw new Error(message);
      if (!lost.includes(message)) lost.push(message);
    }
    return out;
  }

  /** The pictures that an asset has or has had: its own, and those that came with a step. */
  pictures(key: string): Uint8Array[] {
    return [this.source(key).bytes, ...this.parts(this.read(key).versions.flatMap(v => v.steps), []).values()].flatMap(allPictures);
  }

  /** The same list, ready to be worked out. A file that is gone is only a warning then, or nobody could take its step out. */
  private ready(steps: Step[]): Step[] {
    for (const [name, bytes] of this.parts(steps.filter(s => s.file && !hasParts(s.file)), [])) addParts(name, bytes);
    return steps;
  }

  source(key: string): { hash: string; bytes: Uint8Array; model: Model } {
    const path = this.sourcePath(key);
    if (!existsSync(path)) throw new Error(`The source file of ${key} is gone: ${path}`);
    const bytes = new Uint8Array(readFileSync(path)), hash = sha(bytes), known = this.models.get(key);
    if (known?.hash === hash) return known;
    const fresh = { hash, bytes, model: loadModel(bytes) };
    this.models.set(key, fresh);
    return fresh;
  }

  private parse(text: string, name: string): File {
    let file: File | undefined;
    try { file = JSON.parse(text) as File; } catch (e) { throw unreadable(name, e); }
    if (typeof file?.asset !== "string" || !Array.isArray(file.versions)) throw unreadable(name, new Error("it holds no list of versions"));
    // Somebody else may have made this file, and what it names is read and shown to the game's page.
    if (/^([\\/]|[a-z]:)|(^|[\\/])\.\.([\\/]|$)/i.test(file.asset) || file.versions.some(v => v?.steps?.some(s => s.file !== undefined && !/^[0-9a-f]{16}$/.test(s.file)))) throw unreadable(name, new Error("it names a file that is not the project's"));
    const ids = new Set<number>();
    for (const v of file.versions) {
      if (!Number.isSafeInteger(v?.id) || v.id < 1 || ids.has(v.id)) throw unreadable(name, new Error("invalid or repeated version number"));
      ids.add(v.id);
    }
    if (file.current !== 0 && !ids.has(file.current)) throw unreadable(name, new Error(`version ${file.current} is missing`));
    // Copies are called after their file.
    for (const s of file.versions.flatMap(v => v.steps ?? [])) {
      for (const k of ["on", "except"] as const) if (s[k]) s[k] = s[k].map(spelled);
      if (s.ups) s.ups = Object.fromEntries(Object.entries(s.ups).map(([id, up]) => [spelled(id), up]));
    }
    return file;
  }

  private text(key: string) { return existsSync(this.file(key)) ? readFileSync(this.file(key), "utf8") : null; }

  private read(key: string, text = this.text(key)): File {
    if (text === null) return { asset: key, source: "", current: 0, versions: [] };
    const file = this.parse(text, basename(this.file(key)));
    if (spelled(file.asset) !== spelled(key)) throw new Error(`${this.file(key)} belongs to ${file.asset}, not ${key}`);
    return file;
  }

  /** The stamps of the files of the edits folder that this store has written. A file with another one was written by somebody else since. */
  readonly wrote = new Map<string, string>();

  /**
   * Has `change` work on an asset's file and saves what it did. The game, the command line and agents may write at the
   * same time: when the file is no longer the one that was read, `change` starts over from the new one. With `expect`
   * another version than that one is refused instead. Nobody waits for the work, only for that last look and the write.
   */
  private update<T>(key: string, change: (file: File) => T, expect?: number): T {
    const path = this.file(key), name = basename(path), part = `${path}.${process.pid}.tmp`;
    for (let tries = 0; tries < 8; tries++) {
      const text = this.text(key), file = this.read(key, text), was = JSON.stringify(file);
      expectVersion(file, expect);
      const result = change(file);
      if (JSON.stringify(file) === was) return result;
      mkdirSync(this.folder, { recursive: true });
      writeFileSync(part, JSON.stringify(file, null, 1) + "\n");
      const saved = alone(path + ".lock", () => {
        if (this.text(key) !== text) return false;
        if (file.versions.length) { this.wrote.set(name, stamp(part)); renameSync(part, path); } else rmSync(path, { force: true });
        return true;
      });
      rmSync(part, { force: true });
      if (saved) return result;
    }
    throw new Error(`${key} is being changed by somebody else all the time. Nothing was changed. Try again.`);
  }

  /** The list in force, and what can be undone or done again. Needs no source file. */
  get(key: string) {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === file.current), now = file.versions[at];
    let copies: CopyInfo[] = [];
    try { copies = this.copies(key); } catch { /* A broken map takes no edits away. `edited` reports it, and `place` refuses to guess. */ }
    return { key, version: file.current, steps: this.ready(now?.steps ?? []), sliders: now?.sliders ?? [], undo: at >= 0, redo: at + 1 < file.versions.length, copies,
      history: file.versions.map(v => ({ id: v.id, by: v.by, note: v.note, steps: v.steps.map(s => s.id), current: v.id === file.current })) };
  }

  /** Throws when another version than this is in force. */
  expect(key: string, version?: number) { expectVersion(this.read(key), version); }

  /** Whether the source file is another one than at the first edit. */
  changedSource(key: string) { const { source } = this.read(key); return !!source && source !== this.source(key).hash; }

  private now(file: File) { return file.versions.find(v => v.id === file.current); }

  /** What the last new version of each asset has taken the place of: edits that had been undone. */
  private readonly cut = new Map<string, { by: number; versions: Version[] }>();

  /** Adds a version after the current one. The caller has checked the steps. */
  private commit(file: File, version: Omit<Version, "id">) {
    const at = file.versions.findIndex(v => v.id === file.current), last = file.versions[at], next = file.versions.slice(0, at + 1);
    // One drag after another on the same slider is one change.
    const tuned = (a: Step[], b: Step[]) => a.length === b.length ? a.flatMap((s, i) => Object.keys(s.values).filter(k => s.values[k] !== b[i].values[k]).map(k => s.id + "." + k)) : [];
    const again = version.by === "slider" && last?.by === "slider" && at > 0 && version.steps.length === last.steps.length && last.steps.length === next[at - 1].steps.length
      && new Set([...tuned(last.steps, next[at - 1].steps), ...tuned(version.steps, last.steps)]).size === 1;
    const id = again ? last.id : file.versions.reduce((n, v) => Math.max(n, v.id), 0) + 1;
    if (again) next.pop();
    next.push({ id, ...version });
    this.cut.set(file.asset, { by: id, versions: file.versions.slice(at + 1) });
    file.source ||= this.source(file.asset).hash;
    file.versions = next;
    return file.current = id;
  }

  /** Checks a plan and makes it the new version, or throws and changes nothing. */
  apply(key: string, plan: Plan, place: Place, by: Version["by"], note?: string, dry = false, expect?: number) {
    return this.change(key, place, { by, note, dry, expect }, (before, { model }) => {
      const steps = applyPlan(before, plan, [...new Set(model.parts.map(p => p.name))], place), unknown: string[] = [], sliders = plan.sliders?.length === 0 ? [] : slidersFor(steps, before, plan, unknown);
      return { steps, sliders, warnings: by === "cli" ? unknown.map(message => ({ step: "sliders", message })) : [] };
    });
  }

  /** Puts the parts that a GLB from another program has changed in the place of the asset's. `part`: only this one. */
  replace(key: string, other: Uint8Array, place: Place, { part, same, ...how }: { part?: string; same?: (a: Uint8Array, b: Uint8Array) => boolean; note?: string; dry?: boolean; expect?: number } = {}) {
    let kept: string[] = [];
    const given = this.given().filter(g => g.key === key).reverse();
    const done = this.change(key, place, { by: "cli", ...how }, (before, source, file) => {
      const { model } = source, named = this.named(key, before), copy = (place.on ?? named)[0], others = "the others", shapes = new Map<string, string[]>();
      // A step for some copies only says that there are more than the game showed last.
      const meant = place.on ?? (before.some(s => s.on || s.except) && !named.some(c => variant(before, c) === variant(before)) ? [...named, others] : named);
      for (const c of meant) { const now = variant(before, c), same = shapes.get(now); if (same) same.push(c); else shapes.set(now, [c]); }
      // Steps that go by each copy's own way up can still make the same of all of them.
      const looks: { model: Model; list: string[] }[] = [];
      if (shapes.size > 1) for (const list of shapes.values()) {
        const now = evaluate(model, before, list[0]).model, same = looks.find(o => !measureChange(o.model, now).partsChanged.length);
        if (same) same.list.push(...list); else looks.push({ model: now, list });
      }
      // The file has one of their shapes, and nobody can say which.
      if (looks.length > 1) throw new Error(`${meant.join(" and ")} do not look the same now, so one file can't be for all of them. Say which it is for: ${looks.map(l => l.list.filter(c => c !== others).join(",")).map(l => l ? "--copy " + l : "the name of one of the others, once it has been clicked in the game").join(", or ")}.`);
      const last = before.at(-1), again = last?.file && String(last.on) === String(place.on) && !last.except;
      const from = (steps: Step[]) => takeParts(source, evaluate(model, this.ready(steps), copy).model, other, part, same);
      // Without names, a file fits only the version that it was made from.
      const fits = (steps: Step[]) => { try { return from(steps); } catch { return undefined; } };
      let base = before, found = from(before);
      const anew = found.changed;
      // The file has all that the one before it had. That one would only make the list and the game's files longer.
      const without = again && found.whole && anew.length ? fits(before.slice(0, -1)) : undefined;
      if (without) { found = without; base = before.slice(0, -1); }
      kept = found.kept;
      const { changed } = found, warnings = found.warnings.map(message => ({ step: "replace", message })), sliders = this.now(file)?.sliders.filter(s => base.some(b => b.id === s.step)) ?? [];
      // The program may have been given an older version. What it has not changed there is a change now.
      const older = new Map<string, string>(), at = file.versions.findIndex(v => v.id === file.current), text = (steps: Step[]) => JSON.stringify(steps), seen = new Set([text(before)]);
      for (const { id, steps } of [...given.map(({ steps }) => ({ id: steps.length ? file.versions.find(v => text(v.steps) === text(steps))?.id : 0, steps })), ...file.versions.slice(Math.max(0, at - 5), Math.max(0, at)).reverse(), { id: 0, steps: [] }]) {
        if (older.size === anew.length) break;
        if (seen.has(text(steps))) continue;
        seen.add(text(steps));
        const now = fits(steps)?.changed;
        if (now) for (const name of anew) if (!now.includes(name) && !older.has(name)) older.set(name, id === undefined ? "when it was exported before" : `in version ${id}`);
      }
      if (!part && anew.length && given[0]?.source && given[0].source !== source.hash) warnings.push({ step: "replace", message: `${key} has been changed since it was exported. If the file was made from the one before, what is new in ${anew.join(" and ")} there is gone: undo this, and take over only the part that you have changed, with --part.` });
      for (const [name, when] of older) warnings.push({ step: "replace", message: `${name} is as it was ${when}. If the file was made from that one, the edits of ${name} since then are gone: undo this, and take over only the part that you have changed, with --part.` });
      if (!changed.length) return { steps: base, sliders, warnings, copy };
      const name = sha(found.file).slice(0, 16);
      addParts(name, found.file);
      // Nothing names it until the list is saved, and then it has to be there.
      if (!how.dry) writeWhole(this.partsFile(name), found.file);
      // A slider of a step whose work is in the new shape would do nothing any more.
      const steps = withParts(base, name, place), now = evaluate(model, steps, copy).model;
      const works = ({ step, param }: Slider) => {
        const s = steps.find(s => s.id === step)!;
        if (OPERATIONS[s.op].scene) return true;
        const { min, max } = OPERATIONS[s.op].params[param] as NumberParam;
        return [min, max].some(v => v !== s.values[param] && measureChange(now, evaluate(model, steps.map(o => o === s ? { ...s, values: { ...s.values, [param]: v } } : o), copy).model).partsChanged.length);
      };
      return { steps, sliders: sliders.filter(works), warnings, copy };
    });
    return { ...done, kept };
  }

  private change(key: string, place: Place, { by, note, dry, expect }: { by: Version["by"]; note?: string; dry?: boolean; expect?: number },
    how: (before: Step[], source: { hash: string; bytes: Uint8Array; model: Model }, file: File) => { steps: Step[]; sliders: Slider[]; warnings: Result["warnings"]; copy?: string }) {
    return this.update(key, file => {
      const source = this.source(key), { model } = source, before = this.ready(this.now(file)?.steps ?? []);
      if (!model.parts.length) throw new Error(`${key} has nothing that can be edited: ${model.skipped.join(", ") || "no meshes"}`);
      const { steps, sliders, warnings, copy = place.on?.[0] } = how(before, source, file), old = evaluate(model, before, copy).model, now = evaluate(model, steps, copy);
      for (const p of now.model.parts) if (p.position.some(v => !Number.isFinite(v))) throw new Error(`The edit would break the surface of ${p.name}`);
      const changed = JSON.stringify(steps) !== JSON.stringify(before);
      const version = changed && !dry ? this.commit(file, { by, note, steps, sliders }) : file.current;
      const change = measureChange(old, now.model), idle = changed && steps.length === before.length && steps.some(s => s.file) && variant(steps, copy) !== variant(before, copy) && !change.partsChanged.length;
      return { key, version, changed, steps, sliders, warnings: [...now.warnings, ...warnings, ...(idle ? [{ step: "plan", message: "Nothing looks different: what has come back from another program since then has taken the place of what this step works on. Add a new step instead." }] : [])], change };
    }, expect);
  }

  /** Gives a note's version the sliders that came after it, and the versions made from it since, as far as they still
   *  have its steps. A version from before the note, back in force after an undo, stays as it is. Returns the sliders. */
  setSliders(key: string, id: number, plan: Plan): Slider[] {
    return this.update(key, file => {
      const at = file.versions.findIndex(v => v.id === id);
      if (at < 0) return [];
      const sliders = slidersFor(file.versions[at].steps, file.versions[at - 1]?.steps ?? [], plan);
      for (const v of file.versions.slice(at)) {
        const mine = sliders.filter(s => v.steps.some(x => x.id === s.step));
        v.sliders = [...mine, ...v.id === id ? [] : v.sliders.filter(s => !mine.some(m => m.step === s.step && m.param === s.param))].slice(0, 5);
      }
      return sliders;
    });
  }

  /** Throws unless this step has a number of this name that may have this value. */
  checkNumber(key: string, stepId: string, param: string, value: number) { numberOf(this.get(key).steps, stepId, param, value); }

  set(key: string, stepId: string, param: string, value: number, by: Version["by"] = "slider", expect?: number, copy?: string): number {
    return this.update(key, file => {
      const now = this.now(file), steps = now?.steps ?? [], s = numberOf(steps, stepId, param, value);
      if (copy && !applies(s, copy)) throw new Error(`There is no step ${stepId} on ${copy}.`);
      if (s.values[param] === value) return file.current;
      if (copy && s.on?.length !== 1) {
        const next = applyPlan(steps, { change: [{ step: stepId, [param]: value }] }, [], { on: [copy] });
        if (next.length === steps.length) return file.current;
        const own = next[steps.indexOf(s) + 1];
        // The other copies keep theirs.
        const sliders = now!.sliders.flatMap(r => r.step === stepId ? [r, { ...r, step: own.id }] : [r]);
        return this.commit(file, { by, steps: next, sliders });
      }
      return this.commit(file, { by, note: by === "cli" ? `set ${stepId} ${param} ${value}` : undefined, steps: steps.map(x => x === s ? { ...s, values: { ...s.values, [param]: value } } : x), sliders: now!.sliders });
    }, expect);
  }

  /** Moves one version back (-1) or forward (1). Returns the version now in force: 0 is the source. */
  move(key: string, by: -1 | 1, expect?: number): number {
    return this.update(key, file => {
      const at = file.versions.findIndex(v => v.id === file.current), next = at + by;
      if (next < -1 || next >= file.versions.length || (by < 0 && at < 0)) throw new Error(by < 0 ? `${key} has nothing to undo` : `${key} has nothing to redo`);
      return file.current = next < 0 ? 0 : file.versions[next].id;
    }, expect);
  }

  /** Takes back the newest version for good, because the game could not show it or the player has given its note up. What
   *  could be done again before it can be again. Does nothing once another one is in force. */
  drop(key: string, id: number) {
    this.update(key, file => {
      const at = file.versions.findIndex(v => v.id === id);
      if (at < 0 || file.current !== id) return;
      const cut = this.cut.get(file.asset);
      // If somebody has built on this version and undone that change, their newer redo wins.
      file.versions.splice(at, 1, ...at === file.versions.length - 1 && cut?.by === id ? cut.versions : []);
      file.current = file.versions[at - 1]?.id ?? 0;
    });
  }

  private get mapFile() { return join(this.folder, "map.json"); }
  private map(): AssetMap {
    if (!existsSync(this.mapFile)) return {};
    try { return Object.fromEntries(Object.entries(JSON.parse(readFileSync(this.mapFile, "utf8")) as AssetMap ?? {}).map(([key, asset]) => [spelled(key), asset])); } catch (e) { throw unreadable("map.json", e, "The game writes it again when you click objects."); }
  }

  /** The copies the game showed when one of them was last clicked. */
  copies(key: string): CopyInfo[] { return (this.map()[key]?.copies ?? []).map(c => ({ ...c, id: spelled(c.id) })); }

  noteCopies(key: string, name: string, copies: CopyInfo[]) {
    const map = this.map(), entry = { name, copies };
    if (JSON.stringify(map[key]) !== JSON.stringify(entry)) writeWhole(this.mapFile, JSON.stringify({ ...map, [key]: entry }, null, 1) + "\n");
  }

  /** Where an edit from the command line goes: some copies or all, each with its own way up. */
  place(key: string, on?: string[]): Place {
    const known = this.copies(key), steps = this.now(this.read(key))?.steps ?? [], ids = this.named(key, steps);
    if (on) on = [...new Set(on.map(spelled))];
    const bad = on?.filter(id => !ids.includes(id)) ?? [];
    if (bad.length) throw new Error(`${key} has no copy ${bad.join(", ")}. ${ids.length ? `Known: ${ids.join(", ")}.` : "Click one in the game first: that is how copies become known."}`);
    const mine = on ? known.filter(c => on.includes(c.id)) : known, up = mine[0]?.up ?? [0, 1, 0];
    return { up, ups: Object.fromEntries(mine.filter(c => c.up.join() !== up.join()).map(c => [c.id, c.up])), ...(on ? { on } : {}), plain: plainIn(steps) };
  }

  /** The copies that the game showed last, and those that have steps of their own. */
  private named(key: string, steps: Step[]) { return [...new Set([...this.copies(key).map(c => c.id), ...steps.flatMap(s => [...s.on ?? [], ...s.except ?? [], ...Object.keys(s.ups ?? {})])])].sort(); }

  /** Writes the finished GLB files of the version in force: one per shape, named after the copies it is for. */
  export(key: string, out = this.generated): { path: string; copies: string[] | "all" }[] {
    return this.finished(key).map(({ name, bytes, copies }) => { const path = join(out, name); writeWhole(path, bytes); return { path, copies }; });
  }

  private get generated() { return join(this.project, ".threert", "edit"); }
  private get givenFile() { return join(this.generated, "given.json"); }
  /** What other programs were given to work on, the newest last: the steps, and the asset's own file and those written by
   *  their hashes. */
  private given(): { key: string; steps: Step[]; source?: string; files: string[] }[] {
    try { return JSON.parse(readFileSync(this.givenFile, "utf8")); } catch { return []; }
  }

  /** The same for somebody who goes on with them in another program. A file that was changed there since is not written
   *  over, and `replace` can tell when one that comes back was made from an older version. */
  handOut(key: string, out: string): { path: string; copies: string[] | "all" }[] {
    const known = new Set(this.given().flatMap(g => g.files)), files = this.finished(key).map(f => ({ ...f, path: join(out, f.name), hash: sha(f.bytes) }));
    const changed = files.filter(({ path, hash }) => { const there = existsSync(path) ? sha(new Uint8Array(readFileSync(path))) : hash; return there !== hash && !known.has(there); });
    if (changed.length) throw new Error(`${changed.map(f => f.path).join(" and ")} ${changed.length === 1 ? "has" : "have"} been changed since. Nothing was written. Bring that back first, or choose another folder with --out.`);
    for (const { path, bytes } of files) writeWhole(path, bytes);
    // Somebody else may have written one since.
    const mine = { key, steps: this.get(key).steps, source: this.source(key).hash, files: files.map(f => f.hash) };
    mkdirSync(this.generated, { recursive: true });
    alone(this.givenFile + ".lock", () => writeWhole(this.givenFile, JSON.stringify([...this.given().filter(g => JSON.stringify(g) !== JSON.stringify(mine)), mine].slice(-40))));
    return files.map(({ path, copies }) => ({ path, copies }));
  }

  private finished(key: string): { name: string; bytes: Uint8Array; copies: string[] | "all" }[] {
    const { steps: all, version } = this.get(key), { bytes, model } = this.source(key), steps = all.filter(shapes);
    const named = this.named(key, steps), groups = new Map<string, string[]>();
    const split = steps.some(s => s.on || s.except || s.ups);
    // Nobody would see that a part in the file is the old one.
    this.parts(steps);
    for (const c of split ? named : []) { const v = variant(steps, c); groups.set(v, [...groups.get(v) ?? [], c]); }
    const jobs: { copies: string[] | "all"; copy?: string }[] = split ? [...groups.values()].map(g => ({ copies: g, copy: g[0] })) : [{ copies: "all" }];
    return jobs.map(j => {
      const mine = steps.filter(s => applies(s, j.copy));
      const after = evaluate(model, steps, j.copy).model;
      const name = `${fileName(key)}-v${version}${j.copy ? "-" + j.copy.replace("#", "") : ""}.glb`;
      return { name, copies: j.copies, bytes: mine.length ? saveModel(bytes, model, after, { version, steps: mine.map(s => ({ id: s.id, op: s.op, values: s.values })) }) : bytes };
    });
  }
}
