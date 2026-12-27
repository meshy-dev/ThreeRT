// Drafts: what is being worked on, one file per asset in the project's folder .threert/edit. It has the versions of the
// asset's list of operations. The folder is local and git leaves it alone. A draft is for this ThreeRT only: a later one
// need not be able to read it.
//
// The asset's own file is never changed. Undo moves back through the versions; a new edit drops the ones undone before it.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { whyNot } from "./describe.ts";
import { loadModel, saveModel, type Model, type Vec3 } from "./model.ts";
import { applyPlan, checkSteps, evaluate, measureChange, type Plan, type Step } from "./plan.ts";

/** `source`: the hash of the asset's file at the first edit. `current`: the version in force, 0 for the asset as it is. */
interface Draft { asset: string; source: string; current: number; versions: { id: number; note?: string; steps: Step[] }[] }

/** Whether a key names something in the project: a path with no way out of it. */
export const inProject = (key: string) => !!key && !/^([\\/]|[a-z]:)/i.test(key) && !key.split(/[\\/]/).includes("..");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const slashes = (path: string) => path.split(sep).join("/");
/** One spelling for a name: an "ä" on the disk can also be an "a" and two dots, which looks the same. */
const spelled = (name: string) => name.normalize("NFC");
/** The name of an asset's draft. What a file name can't say goes into a hash, so no two assets share one. Upper and lower
 *  case it can say, so the hash leaves them out: where My-Rock.glb and my-rock.glb are one file, their draft is one too.
 *  For the same reason that of rock.GLB ends in .JSON. */
const fileName = (path: string) => {
  const key = path.replace(/\.glb$/i, ".glb"), short = key.replace(/\.glb$/, "").replace(/[^\w.]+/g, "-").replace(/^-+|-+$/g, "") || "asset";
  return /^[\w./]+\.glb$/.test(key) ? short : `${short}-${sha(new TextEncoder().encode(key.replace(/[A-Z](?=.*\.)/g, c => c.toLowerCase()))).slice(0, 8)}`;
};

/** Whether a disk can take two names for one: many don't tell upper from lower case. */
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Reads a draft with the check that plans go through, or says why it can't be read. */
function readDraft(path: string, text: string): Draft {
  const must = (ok: unknown, wrong: string) => { if (!ok) throw new Error(wrong); };
  try {
    const draft = Object(JSON.parse(text)) as Draft, { asset, source, current, versions } = draft;
    must(typeof asset === "string" && inProject(asset), `Its asset is ${JSON.stringify(asset)}, which is no path in the project.`);
    must(sameName(basename(path), fileName(asset) + ".json"), `It is the draft of ${asset}, which belongs in ${fileName(asset)}.json.`);
    must(typeof source === "string" && Array.isArray(versions), "It has no source or no list of versions.");
    must(versions.every((v, i) => Number.isSafeInteger(v?.id) && v.id > (versions[i - 1]?.id ?? 0) && Array.isArray(v.steps) && typeof (v.note ?? "") === "string"),
      "Each version needs a number higher than the one before, and a list of steps.");
    must(current === 0 || versions.some(v => v.id === current), `There is no version ${JSON.stringify(current)}.`);
    must(isDeepStrictEqual(draft, { asset, source, current, versions: versions.map(({ id, note, steps }) => ({ id, ...(note !== undefined && { note }), steps })) }), "It has a field that this ThreeRT does not know.");
    for (const { steps } of versions) checkSteps(steps);
    return draft;
  } catch (e) {
    throw new Error(`The draft ${path} can't be read. ${(e as Error).message.replace(/\s+/g, " ").replace(/\.?$/, ".")} Nothing was changed, and the asset itself is as it was. Delete that file to start again from the asset.`);
  }
}

function expectVersion(draft: Draft, version?: number) {
  if (version !== undefined && draft.current !== version) throw new Error(`${draft.asset} is at version ${draft.current}, not ${version}. Nothing was changed. Look at threert edit show ${draft.asset} and try again.`);
}

/** The number of a process is not enough: in containers that share a folder, several can have the same one. */
const beside = (path: string) => `${path}.${randomUUID().slice(0, 8)}.tmp`;

/** Writes a file completely or not at all, so that nobody reads half of it. */
function writeWhole(path: string, data: Uint8Array | string, put = renameSync) {
  const part = beside(path);
  mkdirSync(dirname(path), { recursive: true });
  try { writeFileSync(part, data); put(part, path); } finally { rmSync(part, { force: true }); }
}

/** Writes a new file, and never over another one. A link is refused where a name was taken a moment ago. Some disks have none. */
export function writeNew(path: string, bytes: Uint8Array) {
  try { return writeWhole(path, bytes, linkSync); } catch { if (!existsSync(path)) return writeWhole(path, bytes); }
  if (sha(new Uint8Array(readFileSync(path))) !== sha(bytes)) throw new Error(`${path} is there already, with something else in it. Nothing was written. Name another folder with --out, or move that file away.`);
}

/** Runs `f` while no other process does. That takes a moment only. A lock that stays was left by a crash, but nobody can
 *  take it away safely: another process could have done so just before, and the lock could be its new one. */
function alone<T>(lock: string, f: () => T): T {
  for (const end = performance.now() + 5000; ;) try { writeFileSync(lock, "", { flag: "wx" }); break; } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    if (performance.now() > end) throw new Error(`Another program is saving this draft, or was stopped while it did. Nothing was changed. Try again, and if this stays, delete ${lock}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
  }
  try { return f(); } finally { rmSync(lock, { force: true }); }
}

interface How { note?: string; /** Which way is up, for new steps. */ up?: Vec3; /** Only says what it would do. */ dry?: boolean; /** Refuses to work on another version than this one. */ expect?: number }

export class Drafts {
  readonly project: string;
  private readonly models = new Map<string, { hash: string; bytes: Uint8Array; model: Model }>();
  constructor(project: string) { this.project = resolve(project); }

  get folder() { return join(this.project, ".threert/edit"); }
  /** Where an asset's draft is. */
  file(key: string) { return join(this.folder, fileName(key) + (/\.glb$/.test(key) ? ".json" : ".JSON")); }

  /** The assets that have a draft, spelled as in `glbs`, and what is wrong with the drafts that can't be read. */
  edited(glbs: string[] = []) {
    const keys: string[] = [], problems: { path: string; message: string }[] = [];
    if (existsSync(this.folder)) for (const f of readdirSync(this.folder)) if (/\.json$/i.test(f)) {
      const path = join(this.folder, f);
      try { const { asset } = readDraft(path, readFileSync(path, "utf8")); keys.push(glbs.find(k => this.same(k, asset)) ?? asset); } catch (e) { problems.push({ path, message: (e as Error).message }); }
    }
    return { keys, problems };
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
    const { keys, problems } = this.edited(glbs), all = [...new Set([...keys, ...glbs])], short = spelled(name).replace(/\.glb$/i, "");
    const found = all.includes(local) ? [local] : all.filter(k => k === name || k.replace(/^.*\//, "").replace(/\.glb$/i, "") === short || fileName(k) === name);
    if (found.length === 1) return found[0];
    throw new Error(found.length ? `${name} could be ${found.join(" or ")}. Give the whole path.` : [`There is no asset ${name} in the folder ${assets}. Known: ${all.join(", ") || "none"}. One elsewhere needs its path.`, ...problems.map(p => p.message)].join("\n"));
  }

  /** Whether two keys are one asset. Where rock.glb and Rock.glb are one file, it keeps its draft when it is renamed from one
   *  to the other. */
  private same(a: string, b: string) {
    return a === b || sameName(this.file(a), this.file(b)) && this.hasSource(a) && this.hasSource(b) && realpathSync.native(this.sourcePath(a)) === realpathSync.native(this.sourcePath(b));
  }

  /** The GLB files in the assets' folder. In a project that is all one folder, not what others put there. */
  glbs(assets = "assets"): string[] {
    const files = (path: string): string[] => {
      const inside = (name: string, plain: boolean) => /^(\.|node_modules$)/.test(name) ? [] : plain ? [join(path, name)] : files(join(path, name));
      // A link can lead to a folder. What can't be read as one is none.
      try { return readdirSync(path, { withFileTypes: true }).flatMap(e => inside(e.name, e.isFile())); } catch { return [path]; }
    };
    return files(join(this.project, assets)).filter(f => /\.glb$/i.test(f)).map(f => spelled(slashes(relative(this.project, f)))).sort();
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

  private read(key: string, text = this.text(key)): Draft {
    if (text === null) return { asset: key, source: "", current: 0, versions: [] };
    const draft = readDraft(this.file(key), text);
    if (!this.same(draft.asset, key)) throw new Error(`${this.file(key)} is the draft of ${draft.asset}, not of ${key}`);
    return { ...draft, asset: key };
  }

  /**
   * Has `change` work on an asset's draft and saves what it did. Several people and agents may write at the same time:
   * when the draft is no longer the one that was read, `change` starts over from the new one. With `expect` another
   * version than that one is refused instead. Nobody waits for the work, only for that last look and the write.
   */
  private update<T>(key: string, change: (draft: Draft) => T, expect?: number): T {
    const path = this.file(key), part = beside(path);
    for (let tries = 0; tries < 8; tries++) {
      const text = this.text(key), draft = this.read(key, text), was = JSON.stringify(draft);
      expectVersion(draft, expect);
      const result = change(draft), next = JSON.stringify(draft);
      if (next === was) return result;
      // What the next command could not read is never saved.
      readDraft(path, next);
      this.makeFolder();
      try {
        writeFileSync(part, next);
        if (alone(path + ".lock", () => this.text(key) === text && (renameSync(part, path), true))) return result;
      } finally { rmSync(part, { force: true }); }
    }
    throw new Error(`${key} is being changed by somebody else all the time. Nothing was changed. Try again.`);
  }

  /** Whatever the project's own rules for git say, this one keeps the drafts out of it. */
  private makeFolder() {
    const rule = join(this.folder, ".gitignore"), all = "*\n";
    if (!existsSync(rule) || readFileSync(rule, "utf8") !== all) writeWhole(rule, all);
  }

  /** The list in force, and all others. Needs no source file. */
  get(key: string) {
    const { current, versions } = this.read(key);
    return { key, version: current, steps: versions.find(v => v.id === current)?.steps ?? [],
      history: versions.map(v => ({ id: v.id, note: v.note, steps: v.steps.map(s => s.id), current: v.id === current })) };
  }

  /** Throws when another version than this is in force. */
  expect(key: string, version?: number) { expectVersion(this.read(key), version); }

  /** Whether the edits run on another source file than the one that they were made for. */
  changedSource(key: string) { const { source, current } = this.read(key); return !!current && source !== this.source(key).hash; }

  private now(draft: Draft) { return draft.versions.find(v => v.id === draft.current)?.steps ?? []; }

  /** Adds a version after the current one. The caller has checked the steps, on the source file with this hash. */
  private commit(draft: Draft, steps: Step[], source: string, note?: string) {
    const { versions, current } = draft, id = (versions.at(-1)?.id ?? 0) + 1;
    draft.versions = [...versions.slice(0, versions.findIndex(v => v.id === current) + 1), { id, note, steps }];
    if (!current) draft.source = source;
    return draft.current = id;
  }

  /** Checks a plan and makes it the new version, or throws and changes nothing. */
  apply(key: string, plan: Plan, { note, up, dry, expect }: How = {}) {
    return this.update(key, draft => {
      const { model, hash } = this.source(key), before = this.now(draft);
      if (!model.parts.length) throw new Error(`${key} has ${whyNot(model.skipped)}`);
      const steps = applyPlan(before, plan, [...new Set(model.parts.map(p => p.name))], up), old = evaluate(model, before).model, now = evaluate(model, steps);
      for (const p of now.model.parts) if ([p.position, p.toAsset].some(list => list.some((v: number) => !Number.isFinite(Math.fround(v))))) throw new Error(`The edit would break the surface of ${p.name}`);
      const changed = !isDeepStrictEqual(steps, before), version = changed && !dry ? this.commit(draft, steps, hash, note) : draft.current;
      return { key, version, changed, steps, warnings: now.warnings, change: measureChange(old, now.model) };
    }, expect);
  }

  /** Changes one number of a step. */
  set(key: string, id: string, param: string, value: number, how: How = {}) {
    return this.apply(key, { change: [{ step: id, [param]: value }] }, { note: `set ${id} ${param} ${value}`, ...how });
  }

  /** Moves one version back (-1) or forward (1). Returns the version now in force: 0 is the source. */
  move(key: string, by: -1 | 1, expect?: number): number {
    return this.update(key, draft => {
      const at = draft.versions.findIndex(v => v.id === draft.current), next = at + by;
      if (next < -1 || next >= draft.versions.length) throw new Error(`${key} has nothing to ${by < 0 ? "undo" : "redo"}`);
      return draft.current = next < 0 ? 0 : draft.versions[next].id;
    }, expect);
  }

  /** The version in force as a file, with the model that is in it and a name for it. */
  finished(key: string, expect?: number) {
    const draft = this.read(key), { bytes, model: source } = this.source(key);
    expectVersion(draft, expect);
    const { model, warnings } = evaluate(source, this.now(draft));
    return { version: draft.current, name: `${fileName(key)}-v${draft.current}.glb`, bytes: saveModel(bytes, source, model), model, warnings };
  }
}
