// Where edits live in a game project.
//
//   edits/<asset>.json   the versions of one asset's operation list (file.ts), tracked by git. A path with more in it than
//                        plain letters, digits, _ and . has a hash at the end, so that no two share a file
//
// A source file is never changed. Undo moves back through the versions; a new edit drops the ones undone before it.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FORMAT, inProject, readEdits, writeEdits, type EditsFile } from "./file.ts";
import { whyNot } from "./describe.ts";
import { loadModel, saveModel, type Model } from "./model.ts";
import { applyPlan, evaluate, measureChange, type Place, type Plan, type Result, type Step } from "./plan.ts";
import { OPERATIONS } from "./ops.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const slashes = (path: string) => path.split(sep).join("/");
/** One spelling for a name: an "ä" on the disk can also be an "a" and two dots, which looks the same. */
const spelled = (name: string) => name.normalize("NFC");
/** The file name of an asset's list. What a file name can't say goes into a hash, so no two assets share one. */
const fileName = (key: string) => {
  const short = key.replace(/\.glb$/i, "").replace(/[^\w.]+/g, "-").replace(/^-+|-+$/g, "") || "asset";
  return /^[\w./]+\.glb$/.test(key) ? short : `${short}-${sha(new TextEncoder().encode(key)).slice(0, 8)}`;
};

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

interface How { note?: string; /** Only says what it would do. */ dry?: boolean; /** Refuses to work on another version than this one. */ expect?: number }

export class Store {
  readonly project: string;
  private readonly models = new Map<string, { hash: string; bytes: Uint8Array; model: Model }>();
  constructor(project: string) { this.project = resolve(project); }

  get folder() { return join(this.project, "edits"); }
  /** Where an asset's list is. */
  file(key: string) { return join(this.folder, fileName(key) + ".json"); }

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

  private sourcePath(key: string) {
    if (!inProject(key)) throw new Error(`${key} is not in the project ${this.project}`);
    const path = join(this.project, key);
    if (key === key.normalize("NFD") || existsSync(path)) return path;
    // A disk that tells spellings apart has another one.
    return key.split("/").reduce((dir, name) => join(dir, (existsSync(dir) && readdirSync(dir).find(f => spelled(f) === name)) || name), this.project);
  }

  hasSource(key: string) { return existsSync(this.sourcePath(key)); }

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
    return { key, version: file.current, steps: now?.steps ?? [],
      history: file.versions.map(v => ({ id: v.id, by: v.by, note: v.note, steps: v.steps.map(s => s.id), current: v.id === file.current })) };
  }

  /** Throws when another version than this is in force. */
  expect(key: string, version?: number) { expectVersion(this.read(key), version); }

  /** Whether the source file is another one than at the first edit. */
  changedSource(key: string) { const { source } = this.read(key); return !!source && source !== this.source(key).hash; }

  private now(file: EditsFile) { return file.versions.find(v => v.id === file.current); }

  /** Adds a version after the current one. The caller has checked the steps. */
  private commit(file: EditsFile, steps: Step[], note?: string) {
    const id = file.versions.reduce((n, v) => Math.max(n, v.id), 0) + 1;
    file.versions = [...file.versions.slice(0, file.versions.findIndex(v => v.id === file.current) + 1), { id, by: "cli", note, steps }];
    file.source ||= this.source(file.asset).hash;
    return file.current = id;
  }

  /** Checks a plan and makes it the new version, or throws and changes nothing. */
  apply(key: string, plan: Plan, place: Place = {}, how: How = {}) {
    return this.change(key, how, (before, { parts }) => applyPlan(before, plan, [...new Set(parts.map(p => p.name))], place));
  }

  private change(key: string, { note, dry, expect }: How, make: (before: Step[], model: Model) => Step[]) {
    return this.update(key, file => {
      const { model } = this.source(key), before = this.now(file)?.steps ?? [];
      if (!model.parts.length) throw new Error(`${key} has ${whyNot(model.skipped)}`);
      const steps = make(before, model), old = evaluate(model, before).model, now = evaluate(model, steps);
      for (const p of now.model.parts) if (p.position.some(v => !Number.isFinite(v))) throw new Error(`The edit would break the surface of ${p.name}`);
      const changed = JSON.stringify(steps) !== JSON.stringify(before), version = changed && !dry ? this.commit(file, steps, note) : file.current;
      return { key, version, changed, steps, warnings: now.warnings, change: measureChange(old, now.model) };
    }, expect);
  }

  /** Changes one number of a step. */
  set(key: string, id: string, param: string, value: number, how: How = {}) {
    return this.change(key, { note: `set ${id} ${param} ${value}`, ...how }, before => {
      const s = numberOf(before, id, param, value);
      return before.map(x => x === s ? { ...s, values: { ...s.values, [param]: value } } : x);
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

  /** Writes the finished GLB of the version in force. */
  handOut(key: string, out: string, expect?: number): { path: string; warnings: Result["warnings"] } {
    const { name, bytes, warnings } = this.finished(key, expect), path = join(out, name);
    if (existsSync(path) && sha(new Uint8Array(readFileSync(path))) !== sha(bytes)) throw new Error(`${path} has been changed since. Nothing was written. Bring that back first, or choose another folder with --out.`);
    writeWhole(path, bytes);
    return { path, warnings };
  }

  private finished(key: string, expect?: number) {
    const file = this.read(key), steps = this.now(file)?.steps ?? [], { bytes, model } = this.source(key), version = file.current;
    expectVersion(file, expect);
    const { model: after, warnings } = evaluate(model, steps);
    return { name: `${fileName(key)}-v${version}.glb`, warnings, bytes: steps.length ? saveModel(bytes, model, after) : bytes };
  }
}
