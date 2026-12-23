// Where edits live in a game project.
//
//   edits/<asset>.json         the versions of one asset's operation list, tracked by git
//   edits/map.json             which copies of an asset the game shows, and which way up they stand
//   edits/made/<asset>.glb     the source of a mesh that the game builds in code, saved on its first edit
//   .threert/edit/<asset>-*.glb  generated files, ignored by git
//
// A source file is never changed. Undo moves back through the versions; a new edit drops the ones undone before it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadModel, saveModel, type Model, type Vec3 } from "./edit-model.ts";
import { applies, applyPlan, evaluate, measureChange, slidersFor, variant, type Place, type Plan, type Slider, type Step } from "./edit-plan.ts";
import { OPERATIONS } from "./edit-ops.ts";

export interface Version { id: number; by: "note" | "slider" | "cli"; note?: string; steps: Step[]; sliders: Slider[] }
interface File { asset: string; source: string; current: number; versions: Version[] }
export interface CopyInfo { id: string; up: Vec3 }
type AssetMap = Record<string, { name: string; copies: CopyInfo[] }>;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fileName = (key: string) => key.replace(/\.glb$/i, "").replace(/[^\w.-]+/g, "-").replace(/^-+/, "") || "asset";

/** Writes a file completely or not at all, so a reader never sees half of it. */
export function writeWhole(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  const part = `${path}.${process.pid}.tmp`;
  writeFileSync(part, data);
  renameSync(part, path);
}

export class Store {
  readonly project: string;
  private readonly models = new Map<string, { hash: string; bytes: Uint8Array; model: Model }>();
  constructor(project: string) { this.project = resolve(project); }

  get folder() { return join(this.project, "edits"); }
  file(key: string) { return join(this.folder, fileName(key) + ".json"); }
  private madeFile(key: string) { return join(this.folder, "made", fileName(key) + ".glb"); }

  /** The assets with edits. */
  keys(): string[] {
    if (!existsSync(this.folder)) return [];
    return readdirSync(this.folder).filter(f => f.endsWith(".json") && f !== "map.json").map(f => (JSON.parse(readFileSync(join(this.folder, f), "utf8")) as File).asset);
  }

  /** The key of an asset named on a command line: its path, or its file's name when only one asset has it. */
  resolveKey(name: string, assets = "assets"): string {
    const edited = this.keys(), all = [...new Set([...edited, ...this.glbs(assets)])];
    const path = isAbsolute(name) ? relative(this.project, name) : name;
    const found = all.filter(k => k === path || k === name || k.replace(/^.*\//, "").replace(/\.glb$/i, "") === name.replace(/\.glb$/i, "") || fileName(k) === name);
    if (found.length === 1) return found[0];
    if (path.toLowerCase().endsWith(".glb") && existsSync(join(this.project, path))) return path;
    throw new Error(found.length ? `${name} could be ${found.join(" or ")}. Give the whole path.` : `There is no asset ${name}. Known: ${all.join(", ") || "none"}.`);
  }

  glbs(assets = "assets"): string[] {
    const root = join(this.project, assets);
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true, encoding: "utf8" }).filter(f => /\.glb$/i.test(f)).map(f => relative(this.project, join(root, f)).split("\\").join("/")).sort();
  }

  saveMade(key: string, glb: Uint8Array) { if (!existsSync(this.madeFile(key))) writeWhole(this.madeFile(key), glb); }

  private sourcePath(key: string) { return key.startsWith("code:") ? this.madeFile(key) : join(this.project, key); }

  source(key: string): { hash: string; bytes: Uint8Array; model: Model } {
    const path = this.sourcePath(key);
    if (!existsSync(path)) throw new Error(`The source file of ${key} is gone: ${path}`);
    const bytes = new Uint8Array(readFileSync(path)), hash = sha(bytes), known = this.models.get(key);
    if (known?.hash === hash) return known;
    const fresh = { hash, bytes, model: loadModel(bytes) };
    this.models.set(key, fresh);
    return fresh;
  }

  private read(key: string): File {
    const path = this.file(key);
    if (!existsSync(path)) return { asset: key, source: this.source(key).hash, current: 0, versions: [] };
    const file = JSON.parse(readFileSync(path, "utf8")) as File;
    if (file.asset !== key) throw new Error(`${path} belongs to ${file.asset}, not ${key}`);
    return file;
  }

  private write(file: File) { writeWhole(this.file(file.asset), JSON.stringify(file, null, 1) + "\n"); }

  /** The list in force, and what can be undone or done again. */
  get(key: string) {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === file.current), now = file.versions[at];
    return { key, version: file.current, steps: now?.steps ?? [], sliders: now?.sliders ?? [], undo: at >= 0, redo: at + 1 < file.versions.length, copies: this.copies(key),
      changedSource: file.source !== this.source(key).hash, history: file.versions.map(v => ({ id: v.id, by: v.by, note: v.note, steps: v.steps.map(s => s.id), current: v.id === file.current })) };
  }

  /** Adds a version after the current one. The caller has checked the steps. */
  commit(key: string, version: Omit<Version, "id">) {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === file.current);
    const last = file.versions[at], next = file.versions.slice(0, at + 1);
    // One drag after another on the same slider is one change.
    const tuned = (a: Step[], b: Step[]) => a.length === b.length ? a.flatMap((s, i) => Object.keys(s.values).filter(k => s.values[k] !== b[i].values[k]).map(k => s.id + "." + k)) : [];
    const again = version.by === "slider" && last?.by === "slider" && at > 0
      && new Set([...tuned(last.steps, next[at - 1].steps), ...tuned(version.steps, last.steps)]).size === 1;
    const id = again ? last.id : file.versions.reduce((n, v) => Math.max(n, v.id), 0) + 1;
    if (again) next.pop();
    next.push({ id, ...version });
    file.versions = next;
    file.current = id;
    this.write(file);
    return id;
  }

  /** Checks a plan and makes it the new version, or throws and changes nothing. */
  apply(key: string, plan: Plan, place: Place, by: Version["by"], note?: string, dry = false) {
    const before = this.get(key), { model } = this.source(key), names = [...new Set(model.parts.map(p => p.name))];
    if (!model.parts.length) throw new Error(`${key} has nothing that can be edited: ${model.skipped.join(", ") || "no meshes"}`);
    const steps = applyPlan(before.steps, plan, names, place), sliders = plan.sliders?.length === 0 ? [] : slidersFor(steps, before.steps, plan);
    const copy = place.on?.[0], old = evaluate(model, before.steps, copy).model, now = evaluate(model, steps, copy);
    for (const p of now.model.parts) if (p.position.some(v => !Number.isFinite(v))) throw new Error(`The edit would break the surface of ${p.name}`);
    const changed = JSON.stringify(steps) !== JSON.stringify(before.steps);
    const version = changed && !dry ? this.commit(key, { by, note, steps, sliders }) : before.version;
    return { key, version, changed, steps, sliders, warnings: now.warnings, change: measureChange(old, now.model) };
  }

  /** Gives a version the sliders that came after it. Returns them. */
  setSliders(key: string, id: number, plan: Plan): Slider[] {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === id), v = file.versions[at];
    if (!v) return [];
    v.sliders = slidersFor(v.steps, file.versions[at - 1]?.steps ?? [], plan);
    this.write(file);
    return v.sliders;
  }

  set(key: string, stepId: string, param: string, value: number, by: Version["by"] = "slider") {
    const now = this.get(key), s = now.steps.find(x => x.id === stepId);
    if (!s) throw new Error(`There is no step ${stepId}. Steps: ${now.steps.map(x => x.id).join(", ") || "none"}.`);
    const p = OPERATIONS[s.op].params[param];
    if (p?.kind !== "number") throw new Error(`${s.op} has no number called ${param}. Numbers: ${Object.entries(OPERATIONS[s.op].params).filter(([, q]) => q.kind === "number").map(([k]) => k).join(", ") || "none"}.`);
    if (!(value >= p.min && value <= p.max)) throw new Error(`${param} is ${value}. Allowed: ${p.min} to ${p.max} (${p.unit}). For example ${p.default}.`);
    if (s.values[param] === value) return now.version;
    return this.commit(key, { by, note: by === "cli" ? `set ${stepId} ${param} ${value}` : undefined, steps: now.steps.map(x => x === s ? { ...s, values: { ...s.values, [param]: value } } : x), sliders: now.sliders });
  }

  /** Moves one version back (-1) or forward (1). Returns the version now in force: 0 is the source. */
  move(key: string, by: -1 | 1): number {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === file.current), next = at + by;
    if (next < -1 || at + by >= file.versions.length || (by < 0 && at < 0)) throw new Error(by < 0 ? `${key} has nothing to undo` : `${key} has nothing to redo`);
    file.current = next < 0 ? 0 : file.versions[next].id;
    this.write(file);
    return file.current;
  }

  /** Takes back the newest version for good, because the game could not show it. */
  drop(key: string, id: number) {
    const file = this.read(key), at = file.versions.findIndex(v => v.id === id);
    if (at < 0 || file.current !== id) return;
    file.versions.splice(at);
    file.current = file.versions.at(-1)?.id ?? 0;
    if (file.versions.length) this.write(file); else rmSync(this.file(key), { force: true });
  }

  private get mapFile() { return join(this.folder, "map.json"); }
  private map(): AssetMap { return existsSync(this.mapFile) ? JSON.parse(readFileSync(this.mapFile, "utf8")) as AssetMap : {}; }

  /** The copies the game showed when one of them was last clicked. */
  copies(key: string): CopyInfo[] { return this.map()[key]?.copies ?? []; }

  noteCopies(key: string, name: string, copies: CopyInfo[]) {
    const map = this.map(), entry = { name, copies };
    if (JSON.stringify(map[key]) !== JSON.stringify(entry)) writeWhole(this.mapFile, JSON.stringify({ ...map, [key]: entry }, null, 1) + "\n");
  }

  /** Where an edit from the command line goes: some copies or all, each with its own way up. */
  place(key: string, on?: string[]): Place {
    const known = this.copies(key), bad = on?.filter(id => !known.some(c => c.id === id)) ?? [];
    if (bad.length) throw new Error(`${key} has no copy ${bad.join(", ")}. ${known.length ? `Known: ${known.map(c => c.id).join(", ")}.` : "Click one in the game first: that is how copies become known."}`);
    const mine = on ? known.filter(c => on.includes(c.id)) : known, up = mine[0]?.up ?? [0, 1, 0];
    return { up, ups: Object.fromEntries(mine.filter(c => c.up.join() !== up.join()).map(c => [c.id, c.up])), ...(on && on.length < known.length ? { on } : {}) };
  }

  /** The finished GLB files of the version in force: one per shape, named after the copies it is for. */
  export(key: string, out = join(this.project, ".threert", "edit")): { path: string; copies: string[] | "all" }[] {
    const { steps, version, copies } = this.get(key), { bytes, model } = this.source(key);
    const named = [...new Set([...copies.map(c => c.id), ...steps.flatMap(s => [...s.on ?? [], ...s.except ?? []])])].sort(), groups = new Map<string, string[]>();
    const split = steps.some(s => s.on || s.except || s.ups);
    for (const c of split ? named : []) { const v = variant(steps, c); groups.set(v, [...groups.get(v) ?? [], c]); }
    const jobs: { copies: string[] | "all"; copy?: string }[] = split ? [...groups.values()].map(g => ({ copies: g, copy: g[0] })) : [{ copies: "all" }];
    return jobs.map(j => {
      const mine = steps.filter(s => applies(s, j.copy));
      const after = evaluate(model, steps, j.copy).model;
      const path = join(out, `${fileName(key)}-v${version}${j.copy ? "-" + j.copy.replace("#", "") : ""}.glb`);
      writeWhole(path, mine.length ? saveModel(bytes, model, after, { version, steps: mine.map(s => ({ id: s.id, op: s.op, values: s.values })) }) : bytes);
      return { path, copies: j.copies };
    });
  }
}
