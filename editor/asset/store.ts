// Where edits live in a game project.
//
//   edits/<asset>.json         the versions of one asset's operation list (file.ts), tracked by git. A path with more in
//                              it than plain letters, digits, _ and . has a hash at the end, so that no two share a file
//   edits/made/<asset>.glb     the source of a mesh that the game builds in code, saved on its first edit
//   edits/parts/<hash>.glb     parts that were changed in another program, named by the steps that put them there
//   .threert/edit/copies.json  the copies of each asset that the game showed last. It writes them again when they are gone
//   .threert/edit/given.json   what the export command has written for other programs
//
// A source file is never changed. Undo moves back through the versions; a new edit drops the ones undone before it.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FORMAT, inProject, readEdits, writeEdits, type CopyFacts, type EditsFile, type Version } from "./file.ts";
import { whyNot } from "./describe.ts";
import { loadModel, saveModel, type Model, type Vec3 } from "./model.ts";
import { applies, applyPlan, evaluate, measureChange, shapes, slidersFor, variant, withParts, type Place, type Plan, type Result, type Slider, type Step } from "./plan.ts";
import { OPERATIONS, type NumberParam } from "./ops.ts";
import { addParts, hasParts, unknownIn } from "./parts.ts";
import { allPictures } from "./pictures.ts";
import { takeParts } from "./take.ts";

/** A copy as the game shows it. */
export interface CopyInfo extends CopyFacts { id: string; up: Vec3 }

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const slashes = (path: string) => path.split(sep).join("/");
/** One spelling for a name: an "ä" on the disk can also be an "a" and two dots, which looks the same. */
const spelled = (name: string) => name.normalize("NFC");
/** A name as a file name. What a file name can't say goes into a hash, unless the name is `plain`, so no two share one. */
const inFile = (name: string, plain: boolean) => {
  const short = name.replace(/[^\w.]+/g, "-").replace(/^-+|-+$/g, "") || "asset";
  return plain ? short : `${short}-${sha(new TextEncoder().encode(name)).slice(0, 8)}`;
};
const fileName = (key: string) => /^[\w./]+\.glb$/.test(key) ? inFile(key.slice(0, -4), true) : inFile(key, false).replace(/\.glb(?=-\w{8}$)/i, "");

function expectVersion(file: EditsFile, version?: number) {
  if (version !== undefined && file.current !== version) throw new Error(`${file.asset} is at version ${file.current}, not ${version}. Nothing was changed. Look at threert edit show ${file.asset} and try again.`);
}

/** The step whose number is meant. Throws unless it is there and may have this value. */
function numberOf(steps: Step[], id: string, param: string, value: number): Step {
  const s = steps.find(x => x.id === id), numbers = (t: Step) => Object.entries(OPERATIONS[t.op].params).filter(([, q]) => q.kind === "number").map(([k]) => k);
  const example = (t: Step | undefined, name = t && numbers(t)[0]) => name ? ` For example ${t!.id}.${name} ${t!.values[name]}.` : "";
  if (!s) throw new Error(`There is no step ${id}. Steps: ${steps.map(x => x.id).join(", ") || "none"}.${example(steps.find(t => numbers(t).length))}`);
  const p = OPERATIONS[s.op].params[param];
  if (p && p.kind !== "number") throw new Error(`${param} of ${id} is no number. A plan changes it: {"change":[${JSON.stringify({ step: id, [param]: s.values[param] })}]}`);
  if (!p) throw new Error(`${s.op} has no number called ${param}. Numbers: ${numbers(s).join(", ") || "none"}.${example(s)}`);
  if (!(value >= p.min && value <= p.max)) throw new Error(`${param} is ${value}. Allowed: ${p.min} to ${p.max} (${p.unit}). For example ${id}.${param} ${Number.isFinite(value) ? Math.min(p.max, Math.max(p.min, value)) : p.default}.`);
  return s;
}

/** The number of a process is not enough: in containers that share a folder, several can have the same one. */
const beside = (path: string) => `${path}.${randomUUID().slice(0, 8)}.tmp`;

/** Writes a file completely or not at all, so a reader never sees half of it. */
function writeWhole(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  const part = beside(path);
  try { writeFileSync(part, data); renameSync(part, path); } finally { rmSync(part, { force: true }); }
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

/** The copies that a list of steps names, and those among them that it treats in another way than the rest. */
const copiesIn = (steps: Step[]) => [...new Set([...apart(steps), ...steps.flatMap(s => Object.keys(s.ups ?? {}))])];
const apart = (steps: Step[]) => [...new Set(steps.flatMap(s => [...s.on ?? [], ...s.except ?? []]))];
/** The 2 of rock#2. */
const numberIn = (id: string) => Number(id.slice(id.lastIndexOf("#") + 1)) || 0;
const MOST = 200;
/** What an edits file keeps of the copies: all of them, or of a whole forest those that have steps of their own (`names`),
 *  the first of each level, and then those next to the ones in `near`, up to 200. */
function known(copies: CopyInfo[], names: string[], near: string[]): Record<string, CopyFacts> {
  const own = new Set(names), levels = new Set<number | undefined>(), numbers = near.map(numberIn), rank = new Map<CopyInfo, number>();
  for (const c of copies) { rank.set(c, own.has(c.id) ? -2 : !levels.has(c.level) ? -1 : numbers.reduce((far, n) => Math.min(far, Math.abs(n - numberIn(c.id))), Infinity)); levels.add(c.level); }
  const kept = new Set([...copies].sort((a, b) => rank.get(a)! - rank.get(b)!).slice(0, Math.max(MOST, own.size)));
  return Object.fromEntries(copies.filter(c => kept.has(c)).map(({ id, up, ...facts }) => [id, { ...(up.join() !== "0,1,0" ? { up } : {}), ...facts }]));
}

export class Store {
  readonly project: string;
  private readonly models = new Map<string, { hash: string; bytes: Uint8Array; model: Model }>();
  constructor(project: string) { this.project = resolve(project); }

  get folder() { return join(this.project, "edits"); }
  /** Where an asset's list is. */
  file(key: string) { return join(this.folder, fileName(key) + ".json"); }
  private madeFile(key: string) { return join(this.folder, "made", fileName(key) + ".glb"); }

  /** The assets with edits, and what is wrong with the files that can't be read. */
  edited(): { keys: string[]; problems: { file: string; message: string }[] } {
    const keys: string[] = [], problems: { file: string; message: string }[] = [];
    const attempt = (file: string, read: () => void) => { try { read(); } catch (e) { problems.push({ file, message: (e as Error).message }); } };
    if (existsSync(this.folder)) for (const f of readdirSync(this.folder)) if (f.endsWith(".json")) attempt(f, () => keys.push(this.keyOf(f)));
    return { keys: [...new Set(keys)], problems };
  }

  /** The asset whose edits are in this file of the edits folder. */
  keyOf(file: string): string {
    const { asset } = readEdits(readFileSync(join(this.folder, file), "utf8"), file);
    if (fileName(asset) + ".json" !== file) throw new Error(`edits/${file} holds the edits of ${asset}, which belong in edits/${fileName(asset)}.json`);
    return asset;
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
    const found = all.includes(local) ? [local] : all.filter(k => k === name || k.replace(/^.*\//, "").replace(/\.glb$/i, "") === short || fileName(k) === name);
    if (found.length === 1) return found[0];
    throw new Error(found.length ? `${name} could be ${found.join(" or ")}. Give the whole path.` : [`There is no asset ${name} in the folder ${assets}. Known: ${all.join(", ") || "none"}. One elsewhere needs its path.`, ...problems.map(p => p.message)].join("\n"));
  }

  glbs(assets = "assets"): string[] {
    const root = join(this.project, assets);
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true, encoding: "utf8" }).filter(f => /\.glb$/i.test(f)).map(f => spelled(slashes(relative(this.project, join(root, f))))).sort();
  }

  /** Keeps a mesh that the game has built, so that it has a source like any other. The running game will call it. */
  saveMade(key: string, glb: Uint8Array) { if (!existsSync(this.madeFile(key))) writeWhole(this.madeFile(key), glb); }

  private sourcePath(key: string) {
    if (!inProject(key)) throw new Error(`${key} is not in the project ${this.project}`);
    if (key.startsWith("code:")) return this.madeFile(key);
    const path = join(this.project, key);
    if (key === key.normalize("NFD") || existsSync(path)) return path;
    // A disk that tells spellings apart has another one.
    return key.split("/").reduce((dir, name) => join(dir, (existsSync(dir) && readdirSync(dir).find(f => spelled(f) === name)) || name), this.project);
  }

  hasSource(key: string) { return existsSync(this.sourcePath(key)); }

  private partsFile(name: string) { return join(this.folder, "parts", name + ".glb"); }

  /** The files that these steps take parts from, by their names. One that can't be used gets a line in
   *  `lost`. Without such a list this throws. */
  parts(steps: Step[], lost?: string[]): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const { id, file } of steps) if (file && !out.has(file)) {
      const path = this.partsFile(file), bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined, same = bytes && sha(bytes).slice(0, 16) === file, news = same && unknownIn(bytes);
      if (same && !news) { out.set(file, bytes); continue; }
      const message = news ? `edits/parts/${file}.glb has ${news} for ${id}, which this ThreeRT does not know. If a newer ThreeRT wrote it, update this one.` : `edits/parts/${file}.glb ${bytes ? "is not what it was" : "is not there"}, and ${id} takes its parts from it. Bring it back, or take that step out.`;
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

  private text(key: string) { return existsSync(this.file(key)) ? readFileSync(this.file(key), "utf8") : null; }

  private read(key: string, text = this.text(key)): EditsFile {
    if (text === null) return { format: FORMAT, asset: key, source: "", current: 0, versions: [] };
    const file = readEdits(text, basename(this.file(key)));
    if (file.asset !== key) throw new Error(`${this.file(key)} belongs to ${file.asset}, not ${key}`);
    return file;
  }

  /**
   * Has `change` work on an asset's file and saves what it did. The game, the command line and agents may write at the
   * same time: when the file is no longer the one that was read, `change` starts over from the new one. With `expect`
   * another version than that one is refused instead. Nobody waits for the work, only for that last look and the write.
   */
  private update<T>(key: string, change: (file: EditsFile) => T, expect?: number): T {
    const path = this.file(key), name = basename(path), part = beside(path);
    for (let tries = 0; tries < 8; tries++) {
      const text = this.text(key), file = this.read(key, text), was = JSON.stringify(file);
      expectVersion(file, expect);
      const result = change(file);
      if (JSON.stringify(file) === was) return result;
      mkdirSync(this.folder, { recursive: true });
      const next = writeEdits(file);
      // What the next command could not read is never saved.
      readEdits(next, name);
      try {
        writeFileSync(part, next);
        if (alone(path + ".lock", () => this.text(key) === text && (renameSync(part, path), true))) return result;
      } finally { rmSync(part, { force: true }); }
    }
    throw new Error(`${key} is being changed by somebody else all the time. Nothing was changed. Try again.`);
  }

  /** The list in force, and all others. Needs no source file. */
  get(key: string) {
    const file = this.read(key), now = this.now(file);
    return { key, version: file.current, steps: this.ready(now?.steps ?? []), sliders: now?.sliders ?? [], copies: this.copies(key, file),
      history: file.versions.map(v => ({ id: v.id, by: v.by, note: v.note, steps: v.steps.map(s => s.id), current: v.id === file.current })) };
  }

  /** Throws when another version than this is in force. */
  expect(key: string, version?: number) { expectVersion(this.read(key), version); }

  /** Whether the source file is another one than at the first edit. */
  changedSource(key: string) { const { source } = this.read(key); return !!source && source !== this.source(key).hash; }

  private now(file: EditsFile) { return file.versions.find(v => v.id === file.current); }

  /** Adds a version after the current one. The caller has checked the steps. */
  private commit(file: EditsFile, version: Omit<Version, "id">) {
    const id = file.versions.reduce((n, v) => Math.max(n, v.id), 0) + 1, names = copiesIn(version.steps), has = file.copies ?? {}, isNew = (name: string) => !has[name];
    file.versions = [...file.versions.slice(0, file.versions.findIndex(v => v.id === file.current) + 1), { id, ...version }];
    file.source ||= this.source(file.asset).hash;
    // That others start from its place can come out later than the rest, and is only true of the place that the file has.
    for (const c of this.shown()[file.asset] ?? []) if (c.shared && has[c.id] && String(has[c.id].at) === String(c.at)) has[c.id].shared = true;
    // Somebody else's file can know more than what the game showed here some time ago. What it says of a copy stays, or
    // that copy's steps would go to another one.
    if (apart(version.steps).some(isNew) || Object.keys(has).length < MOST && names.some(isNew)) {
      const own = file.versions.flatMap(v => apart(v.steps));
      const all = this.copies(file.asset, file).map(c => has[c.id] ? { id: c.id, up: [0, 1, 0] as Vec3, ...has[c.id] } : c);
      file.copies = known(all, own, own.length ? own : names);
    }
    return file.current = id;
  }

  /** Checks a plan and makes it the new version, or throws and changes nothing. */
  apply(key: string, plan: Plan, place: Place, by: Version["by"], note?: string, dry = false, expect?: number) {
    return this.change(key, place, { by, note, dry, expect }, (before, { model }) => {
      const steps = applyPlan(before, plan, [...new Set(model.parts.map(p => p.name))], place), unknown: string[] = [], sliders = plan.sliders?.length === 0 ? [] : slidersFor(steps, before, plan, unknown);
      // What only some copies have shows on one of them.
      const text = (list: Step[]) => list.map(s => JSON.stringify(s)), differ = [...steps.filter(s => !text(before).includes(JSON.stringify(s))), ...before.filter(s => !steps.some(o => o.id === s.id))];
      const copy = !place.on && differ.every(s => s.on) ? differ[0]?.on![0] : undefined;
      return { steps, sliders, copy, warnings: by === "cli" ? unknown.map(message => ({ step: "sliders", message })) : [] };
    });
  }

  /** Puts the parts that a GLB from another program has changed in the place of the asset's. `part`: only this one. */
  replace(key: string, other: Uint8Array, place: Place, { part, same, ...how }: { part?: string; same?: (a: Uint8Array, b: Uint8Array) => boolean; note?: string; dry?: boolean; expect?: number } = {}) {
    let kept: string[] = [];
    const given = this.given().filter(g => g.key === key).reverse();
    const done = this.change(key, place, { by: "cli", ...how }, (before, source, file) => {
      const { model } = source, named = this.named(file, before), copy = (place.on ?? named)[0], others = "the others", shapes = new Map<string, string[]>();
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
      if (looks.length > 1) throw new Error(`${meant.join(" and ")} do not look the same now, so one file can't be for all of them. Say which it is for: ${looks.map(l => l.list.filter(c => c !== others).join(",")).map(l => l ? "--copy " + l : "the name of one of the others").join(", or ")}.`);
      const last = before.at(-1), again = last?.file && String(last.on) === String(place.on) && !last.except;
      const from = (steps: Step[]) => takeParts(source, evaluate(model, this.ready(steps), copy).model, other, part, same);
      // Without names, a file fits only the version that it was made from.
      const fits = (steps: Step[]) => { try { return from(steps); } catch { return undefined; } };
      let base = before, found = from(before);
      const anew = found.changed;
      // The file has all that the one before it had. That one would only make the list and the game's files longer.
      const without = again && found.whole && anew.length ? fits(before.slice(0, -1)) : undefined;
      // What only that one took away, such as a picture, would be there again.
      if (without?.whole) { found = without; base = before.slice(0, -1); }
      kept = found.kept;
      const { changed } = found, warnings = found.warnings.map(message => ({ step: "replace", message })), sliders = this.now(file)?.sliders.filter(s => base.some(b => b.id === s.step)) ?? [];
      // The program may have been given an older version. What it has not changed there is a change now.
      const way = part ? "Export it again, and make the change on that file." : `${how.dry ? "Take" : "Undo this, and take"} over only the part that you have changed, with --part.`;
      const older = new Map<string, string>(), at = file.versions.findIndex(v => v.id === file.current), text = (steps: Step[]) => JSON.stringify(steps), seen = new Set([text(before)]);
      for (const { id, steps } of [...given.map(({ steps }) => ({ id: steps.length ? file.versions.find(v => text(v.steps) === text(steps))?.id : 0, steps })), ...file.versions.slice(Math.max(0, at - 5), Math.max(0, at)).reverse(), { id: 0, steps: [] }]) {
        if (older.size === anew.length) break;
        if (seen.has(text(steps))) continue;
        seen.add(text(steps));
        const now = fits(steps)?.changed;
        if (now) for (const name of anew) if (!now.includes(name) && !older.has(name)) older.set(name, id === undefined ? "when it was exported before" : `in version ${id}`);
      }
      if (!part && anew.length && given[0]?.source && given[0].source !== source.hash) warnings.push({ step: "replace", message: `${key} has been changed since it was exported. If the file was made from the one before, what is new in ${anew.join(" and ")} there is gone. ${way}` });
      for (const [name, when] of older) warnings.push({ step: "replace", message: `${name} is as it was ${when}. If the file was made from that one, the edits of ${name} since then are gone. ${way}` });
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
    how: (before: Step[], source: { hash: string; bytes: Uint8Array; model: Model }, file: EditsFile) => { steps: Step[]; sliders: Slider[]; warnings: Result["warnings"]; copy?: string }) {
    return this.update(key, file => {
      const source = this.source(key), { model } = source, before = this.ready(this.now(file)?.steps ?? []);
      if (!model.parts.length) throw new Error(`${key} has ${whyNot(model.skipped)}`);
      const { steps, sliders, warnings, copy = place.on?.[0] } = how(before, source, file), old = evaluate(model, before, copy).model, now = evaluate(model, steps, copy);
      for (const p of now.model.parts) if (p.position.some(v => !Number.isFinite(v))) throw new Error(`The edit would break the surface of ${p.name}`);
      const changed = JSON.stringify(steps) !== JSON.stringify(before);
      const version = changed && !dry ? this.commit(file, { by, note, steps, sliders }) : file.current;
      const change = measureChange(old, now.model), idle = changed && steps.length === before.length && steps.some(s => s.file) && variant(steps, copy) !== variant(before, copy) && !change.partsChanged.length;
      return { key, version, changed, before, steps, sliders, warnings: [...now.warnings, ...warnings, ...(idle ? [{ step: "plan", message: "Nothing looks different: what has come back from another program since then has taken the place of what this step works on. Add a new step instead." }] : [])], change };
    }, expect);
  }

  /** Throws unless this step has a number of this name that may have this value. */
  checkNumber(key: string, stepId: string, param: string, value: number) { numberOf(this.get(key).steps, stepId, param, value); }

  /** Changes one number of a step, for all copies that have it. */
  set(key: string, stepId: string, param: string, value: number, how: { dry?: boolean; expect?: number } = {}) {
    return this.change(key, {}, { by: "cli", note: `set ${stepId} ${param} ${value}`, ...how }, (before, _, file) => {
      const s = numberOf(before, stepId, param, value);
      return { steps: before.map(x => x === s ? { ...s, values: { ...s.values, [param]: value } } : x), sliders: this.now(file)!.sliders, warnings: [], copy: s.on?.[0] };
    });
  }

  /** Moves one version back (-1) or forward (1). Returns the version now in force: 0 is the source. */
  move(key: string, by: -1 | 1, expect?: number): number {
    return this.update(key, file => {
      const at = file.versions.findIndex(v => v.id === file.current), next = at + by;
      if (next < -1 || next >= file.versions.length || (by < 0 && at < 0)) throw new Error(by < 0 ? `${key} has nothing to undo` : `${key} has nothing to redo`);
      return file.current = next < 0 ? 0 : file.versions[next].id;
    }, expect);
  }

  private get shownFile() { return join(this.generated, "copies.json"); }
  /** The copies that the game showed last, of every asset. */
  private shown(): Record<string, CopyInfo[]> {
    try { return JSON.parse(readFileSync(this.shownFile, "utf8")) ?? {}; } catch { return {}; }
  }

  /** The copies that are known: those that the game showed last, and those that are in the edits file from before. */
  copies(key: string, { copies = {} } = this.read(key)): CopyInfo[] {
    const all = new Map(Object.entries(copies).map(([id, facts]): [string, CopyInfo] => [id, { id, up: [0, 1, 0], ...facts }]));
    for (const c of this.shown()[key] ?? []) all.set(c.id, c);
    return [...all.values()].sort((a, b) => numberIn(a.id) - numberIn(b.id));
  }

  /** What the game shows of an asset. The running game will call it. The edits file gets it with the first edit of a copy that it doesn't know yet. One that
   *  it does know has to come under the name that it has there, whatever its number in the game is now. */
  noteCopies(key: string, copies: CopyInfo[]) {
    const mine = copies.map(c => ({ ...c, id: spelled(c.id) })), text = JSON.stringify(mine);
    if (JSON.stringify(this.shown()[key]) === text) return;
    mkdirSync(this.generated, { recursive: true });
    alone(this.shownFile + ".lock", () => writeWhole(this.shownFile, JSON.stringify({ ...this.shown(), [key]: mine })));
  }

  /** Where an edit from the command line goes: some copies or all, each with its own way up. */
  place(key: string, on?: string[]): Place {
    const file = this.read(key), known = this.copies(key, file), ids = this.named(file);
    if (on) on = [...new Set(on.map(spelled))];
    const bad = on?.filter(id => !ids.includes(id)) ?? [];
    if (bad.length) throw new Error(`${key} has no copy ${bad.join(", ")}. ${ids.length ? `Known: ${ids.join(", ")}.` : "None of its copies is known: the game will tell them when the editor runs in it."}`);
    const mine = on ? known.filter(c => on.includes(c.id)) : known, up = mine[0]?.up ?? [0, 1, 0];
    return { up, ups: Object.fromEntries(mine.filter(c => c.up.join() !== up.join()).map(c => [c.id, c.up])), ...(on ? { on } : {}) };
  }

  /** The names of the copies that are known, and of those that have steps of their own. */
  private named(file: EditsFile, steps = this.now(file)?.steps ?? []) { return [...new Set([...this.copies(file.asset, file).map(c => c.id), ...copiesIn(steps)])].sort(); }

  private get generated() { return join(this.project, ".threert", "edit"); }
  private get givenFile() { return join(this.generated, "given.json"); }
  /** What other programs were given to work on, the newest last: the steps, and the asset's own file and those written by
   *  their hashes. */
  private given(): { key: string; steps: Step[]; source?: string; files: string[] }[] {
    try { return JSON.parse(readFileSync(this.givenFile, "utf8")) ?? []; } catch { return []; }
  }

  /** Writes the finished GLB files of the version in force, for somebody who goes on with them in another program: one per
   *  shape, named after the copies it is for. A file that was changed there since is not written over, and `replace` can
   *  tell when one that comes back was made from an older version. */
  handOut(key: string, out: string, expect?: number): { path: string; copies: string[] | "all"; warnings?: Result["warnings"] }[] {
    // The steps that the files are made of, whatever somebody else does meanwhile.
    const { steps, source, made } = this.finished(key, expect), known = new Set(this.given().flatMap(g => g.files)), files = made.map(f => ({ ...f, path: join(out, f.name), hash: sha(f.bytes) }));
    const changed = files.filter(({ path, hash }) => { const there = existsSync(path) ? sha(new Uint8Array(readFileSync(path))) : hash; return there !== hash && !known.has(there); });
    if (changed.length) throw new Error(`${changed.map(f => f.path).join(" and ")} ${changed.length === 1 ? "has" : "have"} been changed since. Nothing was written. Bring that back first, or choose another folder with --out.`);
    for (const { path, bytes } of files) writeWhole(path, bytes);
    // Somebody else may have written one since.
    const mine = { key, steps, source, files: files.map(f => f.hash) };
    mkdirSync(this.generated, { recursive: true });
    alone(this.givenFile + ".lock", () => writeWhole(this.givenFile, JSON.stringify([...this.given().filter(g => JSON.stringify(g) !== JSON.stringify(mine)), mine].slice(-40))));
    return files.map(({ path, copies, warnings }) => ({ path, copies, ...(warnings.length ? { warnings } : {}) }));
  }

  private finished(key: string, expect?: number): { steps: Step[]; source: string; made: { name: string; bytes: Uint8Array; copies: string[] | "all"; warnings: Result["warnings"] }[] } {
    const file = this.read(key), all = this.ready(this.now(file)?.steps ?? []), { bytes, model, hash } = this.source(key), steps = all.filter(shapes), version = file.current;
    expectVersion(file, expect);
    const named = this.named(file, steps), groups = new Map<string, string[]>();
    const split = copiesIn(steps).length > 0;
    // Nobody would see that a part in the file is the old one.
    this.parts(steps);
    for (const c of split ? named : []) { const v = variant(steps, c); groups.set(v, [...groups.get(v) ?? [], c]); }
    const jobs: { copies: string[] | "all"; copy?: string }[] = split ? [...groups.values()].map(g => ({ copies: g, copy: g[0] })) : [{ copies: "all" }];
    // There can be more than are known, such as those of another level.
    if (split && steps.some(s => applies(s)) && !groups.has(variant(steps))) jobs.push({ copies: ["the others"] });
    const made = jobs.map(j => {
      const mine = steps.filter(s => applies(s, j.copy));
      const { model: after, warnings } = evaluate(model, steps, j.copy);
      // The # goes. Behind another number a dash takes its place, or rock1#23 and rock12#3 would be one file.
      const name = `${fileName(key)}-v${version}${j.copy ? "-" + inFile(j.copy.replace(/(?<!\d)#/, ""), /^[\w.]+#\d+$/.test(j.copy)) : ""}.glb`;
      return { name, copies: j.copies, warnings, bytes: mine.length ? saveModel(bytes, model, after, { version, steps: mine.map(s => ({ id: s.id, op: s.op, values: s.values })) }) : bytes };
    });
    return { steps: all, source: hash, made };
  }
}
