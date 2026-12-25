// threert edit: look at a game's 3D assets, change them with a list of operations, take changes back. It works on the
// project's files, without the game.
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { Args } from "../../cli/threert.ts";
import { describe, partFacts, whyNot, writeStep as written } from "../asset/describe.ts";
import { inProject } from "../asset/file.ts";
import { editOptions } from "./flags.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { allPictures } from "../asset/pictures.ts";
import { PLANNED, allowed, evaluate, shapes, type Place, type Plan, type Step, type WrittenStep } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
import { likeness } from "./likeness.ts";

export const EDIT_HELP = `threert edit: change a game's 3D assets with a list of operations

  threert edit list              the project's GLB assets and their edits
  threert edit show <asset>      its parts, sizes, materials, copies and edits
  threert edit ops [operation]   what the operations do, with their values and ranges
  threert edit apply <asset> --step '{"op":"flatten","where":"top"}'   add one operation
  threert edit apply <asset> --plan <file.json | ->   a whole plan, such as
                                 {"add":[{"op":"twist"}],"change":[{"step":"flatten1","depth":0.2}],"remove":["scale1"]}
  threert edit set <asset> <step>.<value> <number>    change one number, like moving a slider
  threert edit replace <asset> --with <file.glb> [--part <name>]   take over what another program has made of it
  threert edit undo <asset>      back to the version before. The next change drops the versions that were undone
  threert edit redo <asset>
  threert edit history <asset>   all versions
  threert edit export <asset> [--out <dir>]   write the edited GLB files (into the current folder)

An asset is a path in the project, or just its file name: assets/rock.glb or rock. list and the file names look in the
folder assets, or in the one that threert.json names as "assets".

To change an asset in another program: export it, change the GLB there, bring it back with replace. The shape, the colours
of its vertices, its pictures and the numbers of its materials are taken over. What the other program has not changed still
follows the steps before it.

Options, with the commands that take them. A command refuses all others.
  --project <dir>   the game project (default: current folder)
  --json            answers as JSON
  --copy <ids>      only these copies, such as rock#2,rock#5 (default: all). show says which are known. The game will tell
                    them when the editor runs in it, and until then there are none (show, apply, replace, set)
  --up <x,y,z>      which way is up, in the asset's own space (default: as the copy stands, or 0,1,0) (show, apply)
  --at <x,y,z>      a spot on the surface, in the asset's own space, for "where": "click". --facing gives its direction (apply)
  --with <file>     the GLB that has come back, --part <name> to take only this part from it (replace)
  --dry-run         check a change and say what it would do, without saving it (apply, replace, set)
  --expect <n>      fail when the asset is not at this version (all commands on an asset)
  --note <text>     what to call the change in the history (apply, replace)

Several programs may edit at once: a change is made to the newest version, or refused when --expect names another.
A plan applies completely or not at all. Edits are kept in the project's edits folder; asset files are never changed.
`;

const writeStep = (s: Step) => ({ ...written(s), ...(s.on ? { on: s.on } : {}), ...(s.except ? { except: s.except } : {}) });

export async function edit(args: Args) {
  const [, command, name, ...rest] = args._, { flags } = args;
  const str = (key: string) => { const v = flags.get(key); if (v === true) throw new Error(`--${key} needs a value`); return v; };
  const project = resolve(str("project") ?? "."), json = flags.has("json");
  const number = (text: string) => text.trim() ? Number(text) : NaN;
  if (!command || command === "help" || flags.has("help")) { console.log(EDIT_HELP); return; }
  if (!Object.hasOwn(editOptions, command)) throw new Error(`There is no threert edit ${command}. Try ${Object.keys(editOptions).join(", ")}.`);
  const takes = [...editOptions[command], "project", "json"], extra = [...flags.keys()].filter(f => !takes.includes(f));
  if (extra.length) throw new Error(`threert edit ${command} does not take ${extra.map(f => "--" + f).join(" or ")}. Nothing was done. It takes ${takes.map(f => "--" + f).join(", ")}.`);
  for (const f of ["dry-run", "json"]) if (typeof flags.get(f) === "string") throw new Error(`--${f} takes no value. Nothing was done.`);
  if (args.twice.length) throw new Error(`threert edit ${command} takes --${args.twice[0]} once. Nothing was done.${args.twice[0] === "step" ? " Several operations go into one --plan." : ""}`);
  const words = args._.slice(2), most = command === "list" ? 0 : command === "set" ? 3 : 1;
  if (words.length > most) throw new Error(`threert edit ${command} takes ${["nothing more", `one ${command === "ops" ? "operation" : "asset"}`, "", "one asset and one number"][most]}, and ${words.slice(most).join(" ")} is left over. Nothing was done.${flags.has("copy") ? " Several copies go into one --copy, with commas." : ""}`);
  if (command === "ops") {
    if (name && !Object.hasOwn(OPERATIONS, name)) throw new Error(`There is no operation ${name}. Operations: ${PLANNED.join(", ")}.`);
    console.log(json ? JSON.stringify(catalogue(name), null, 1) : helpFor(name));
    return;
  }
  if (!existsSync(project)) throw new Error(`There is no folder ${project}`);
  const store = new Store(project), assets = assetsOf(project);
  const say = (data: unknown, text: string) => console.log(json ? JSON.stringify(data, null, 1) : text);

  if (command === "list") {
    const { keys, problems } = store.edited(), files = [...new Set([...store.glbs(assets), ...keys])];
    interface Row { key: string; parts: string[]; version: number; steps: string[]; copies: string[]; skipped: string[]; /** Why it can't be read. */ error?: string }
    const rows = files.map(key => {
      const row: Row = { key, parts: [], version: 0, steps: [], copies: [], skipped: [] };
      try {
        const { version, steps, copies } = store.get(key);
        Object.assign(row, { version, steps: steps.map(s => s.id), copies: copies.map(c => c.id) });
        const { parts, skipped } = store.source(key).model;
        return Object.assign(row, { parts: [...new Set(parts.map(p => p.name))], skipped });
      } catch (e) { return { ...row, error: (e as Error).message }; }
    });
    // A file that can't be read and belongs to none of the assets above.
    for (const p of problems) if (!files.some(key => store.file(key) === join(store.folder, p.file))) rows.push({ key: "edits/" + p.file, parts: [], version: 0, steps: [], copies: [], skipped: [], error: p.message });
    say(rows, rows.map(r => `${r.key}  ·  ${r.error ?? (r.parts.length ? [r.parts.join(", "), ...r.skipped.map(s => "can't be edited: " + s)].join("  ·  ") : whyNot(r.skipped))}${r.version ? `  ·  version ${r.version}: ${r.steps.join(", ") || "as the source"}` : ""}`).join("\n") || `There are no GLB files in ${join(project, assets)}. An asset elsewhere can be named by its path, and threert.json can name another folder as "assets".`);
    return;
  }
  if (!name) throw new Error(`threert edit ${command} <asset>. See threert edit list.`);
  const key = store.resolveKey(name, assets);
  const expect = str("expect") === undefined ? undefined : number(str("expect")!);
  if (Number.isNaN(expect)) throw new Error("--expect needs the number of a version, such as 3");
  // Now, so that no model is asked in vain, and again when the change is saved.
  store.expect(key, expect);
  const vector = (flag: string) => {
    const v = str(flag)?.split(",").map(number);
    if (v && (v.length !== 3 || v.some(n => !Number.isFinite(n)))) throw new Error(`--${flag} needs three numbers such as 0,1,0`);
    if (v && flag !== "at" && v.every(n => !n)) throw new Error(`--${flag} is a direction and can't be 0,0,0`);
    return v as [number, number, number] | undefined;
  };
  // A name can have a comma in it, and each ends with # and a number.
  const copies = () => str("copy")?.trim().split(/(?<=#\d+)\s*,\s*/);
  const place = (): Place => {
    const p = store.place(key, copies()), up = vector("up"), at = vector("at"), facing = vector("facing");
    if (facing && !at) throw new Error("--facing is the direction of the spot that --at names, and there is no --at. Nothing was done.");
    return { ...p, ...(up ? { up, ups: undefined } : {}), ...(at ? { at, facing: facing ?? up ?? p.up } : {}) };
  };

  switch (command) {
    case "show": {
      const now = store.get(key), { model } = store.source(key), at = place(), result = evaluate(model, now.steps, at.on?.[0]), facts = partFacts(result.model, at.up), lost: string[] = [];
      store.parts(now.steps, lost);
      say({ key, version: now.version, size: facts.size, parts: facts.parts, copies: now.copies, steps: now.steps, sliders: now.sliders, skipped: model.skipped, warnings: result.warnings, ...(lost.length ? { lost } : {}) },
        [describe({ name: key, source: model, steps: now.steps, place: at }), `Version ${now.version}${now.copies.length ? `, copies ${now.copies.map(c => c.id).join(", ")}` : ""}`,
          ...result.warnings.map(w => `Warning, ${w.step}: ${w.message}`), ...lost, ...model.skipped.map(s => "Can't be edited: " + s), ...(store.changedSource(key) ? ["The source file has changed since the first edit. The edits run on the new file."] : [])].join("\n"));
      return;
    }
    case "apply": {
      const file = str("plan"), step = str("step");
      if (!file === !step) throw new Error("Give the change as --step '{...}' or --plan <file>");
      const plan: Plan = step ? { add: [parse(step, "--step", STEP) as WrittenStep] } : parse(file === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(file!), "utf8"), file!, `{"add":[${STEP}]}`) as Plan;
      const where = place(), unused = idle(plan, flags.has("at"), flags.has("up"));
      if (unused) throw new Error(`${unused} Nothing was done.`);
      report(store.apply(key, plan, where, "cli", str("note"), flags.has("dry-run"), expect));
      return;
    }
    case "replace": {
      const file = str("with");
      if (!file) throw new Error(`threert edit replace ${name} --with <file.glb>. Write the file to start from with threert edit export ${name} --out <dir>.`);
      if (!existsSync(resolve(file))) throw new Error(`There is no file ${resolve(file)}`);
      const other = new Uint8Array(readFileSync(resolve(file))), same = await likeness(store.pictures(key), allPictures(other));
      const done = store.replace(key, other, store.place(key, copies()), { part: str("part"), same, note: str("note") ?? `from ${basename(file)}`, dry: flags.has("dry-run"), expect });
      report(done, done.kept.length ? `The file does not have ${done.kept.join(", ")}, so ${done.kept.length === 1 ? "that stays as it is" : "those stay as they are"}.` : "");
      return;
    }
    case "set": {
      const [id, param, ...more] = (rest[0] ?? "").split("."), value = number(rest[1] ?? "");
      if (!id || !param || more.length || !Number.isFinite(value)) throw new Error(`threert edit set ${name} <step>.<value> <number>, for example ${example(store, key)}`);
      if (!flags.has("copy")) { report(store.set(key, id, param, value, { dry: flags.has("dry-run"), expect })); return; }
      store.checkNumber(key, id, param, value);
      report(store.apply(key, { change: [{ step: id, [param]: value }] }, place(), "cli", `set ${id} ${param} ${value}`, flags.has("dry-run"), expect));
      return;
    }
    case "undo": case "redo": {
      const version = store.move(key, command === "undo" ? -1 : 1, expect), { steps } = store.get(key);
      say({ key, version, steps: steps.map(writeStep) }, `${key} is at version ${version}: ${steps.map(s => s.id).join(", ") || "as the source"}`);
      return;
    }
    case "history": {
      const { history, version } = store.get(key);
      say(history, [`${version === 0 ? "→" : " "} 0  the source`, ...history.map(h => `${h.current ? "→" : " "} ${h.id}  ${h.steps.join(", ") || "as the source"}${h.note ? `  ·  “${h.note}”` : ""}  (${h.by})`)].join("\n"));
      return;
    }
    case "export": {
      const files = store.handOut(key, resolve(str("out") ?? "."), expect);
      say(files, files.flatMap(f => [`${relative(process.cwd(), f.path)}  ·  ${f.copies === "all" ? "all copies" : f.copies.join(", ")}`,
        ...(f.warnings ?? []).map(w => `Warning, ${w.step}: ${w.message}`)]).join("\n"));
      return;
    }
  }

  function report(r: ReturnType<Store["apply"]> & { kept?: string[] }, said = "") {
    const { change: c } = r, was = r.before.map(s => JSON.stringify(s)), moved = (s: Step) => !shapes(s) && !was.includes(JSON.stringify(s)), size = (v: number[]) => v.map(n => Math.round(n * 1000) / 1000).join(" × ");
    say({ key: r.key, version: r.version, changed: r.changed, steps: r.steps.map(writeStep), sliders: r.sliders, change: c, ...(r.kept ? { kept: r.kept } : {}), warnings: r.warnings }, [
      ...(said ? [said] : []),
      !r.changed ? `${r.key} stays at version ${r.version}: nothing to change` : flags.has("dry-run") ? `${r.key} would change` : `${r.key} is at version ${r.version}`,
      ...(r.changed ? [`Steps: ${r.steps.map(s => s.id).join(", ") || "none"}`, `Size: ${size(c.size.before)} → ${size(c.size.after)} m (x × y × z)`, `Triangles: ${c.triangles}, vertices ${c.verticesBefore} → ${c.vertices}`,
        `Changed parts: ${c.partsChanged.join(", ") || "none"}`, ...(r.steps.some(moved) ? [`${flags.has("dry-run") ? "Nothing shows a move" : "The move is saved, and nothing shows it"} yet: no exported file and no game.`] : [])] : []), ...r.warnings.map(w => `Warning, ${w.step}: ${w.message}`)].join("\n"));
  }
}

/** Why a spot or a way up that was given would have no effect, if so. What is wrong with the plan itself is for apply to say. */
function idle(plan: Plan, at: boolean, up: boolean): string | undefined {
  const list = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.filter(s => s && typeof s === "object") : [];
  const adds = list(plan?.add).map(s => ({ where: s.where, spec: Object.hasOwn(OPERATIONS, String(s.op)) ? OPERATIONS[String(s.op)] : undefined }));
  if (adds.some(s => !s.spec)) return;
  const spot = adds.some(s => (s.where ?? s.spec!.where[0]) === "click") || list(plan?.change).some(c => c.where === "click");
  if (at && !spot) return `--at names a spot, and no step is for it. Put "where":"click" into the step that is, or leave --at out.`;
  if (up && !at && !adds.some(s => !s.spec!.scene)) return "--up is for new steps that shape or paint, and there is none. The others keep the way up that they have.";
}

/** The folder that a project has its assets in. */
function assetsOf(project: string): string {
  const file = join(project, "threert.json");
  if (!existsSync(file)) return "assets";
  let manifest: { assets?: unknown } | null;
  try { manifest = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error(`${file} is not valid JSON: ${(e as Error).message}`); }
  const assets = manifest?.assets ?? "assets";
  if (typeof assets !== "string" || !inProject(assets || ".")) throw new Error(`${file}: assets has to be the name of a folder in the project, and is ${JSON.stringify(assets)}`);
  return assets;
}

function example(store: Store, key: string) {
  const s = store.get(key).steps.find(x => Object.values(OPERATIONS[x.op].params).some(p => p.kind === "number"));
  if (!s) return "flatten1.amount 0.5 (it has no steps with numbers yet)";
  const [param, p] = Object.entries(OPERATIONS[s.op].params).find(([, q]) => q.kind === "number")!;
  return `${s.id}.${param} ${p.default}`;
}

const STEP = '{"op":"flatten","where":"top","amount":0.8}';
function parse(text: string, from: string, example: string): unknown {
  try { return JSON.parse(text); } catch (e) { throw new Error(`${from} is not valid JSON: ${(e as Error).message}. For example '${example}'`); }
}

/** The catalogue as data: what an agent needs to write a plan. `name`: only this operation. */
export function catalogue(name?: string) {
  return Object.entries(OPERATIONS).filter(([op, o]) => name ? op === name : !o.file).map(([op, o]) => ({ op, doc: o.doc, says: o.says, where: o.where, values: Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, { ...p }])) }));
}

function helpFor(name?: string) {
  const one = ([op, o]: [string, (typeof OPERATIONS)[string]]) => [`${op}: ${o.doc}`, `  where: ${o.where.join(", ")}`,
    ...Object.entries(o.params).map(([k, p]) => `  ${k}: ${allowed(p)}, default ${p.default}. ${p.doc}`), ...(o.scene ? ["  On the command line nobody looks at it: right is the world's +x, up +y and away -z."] : o.view ? ["  On the command line nobody looks at it: right is the asset's own +x and away its -z, or two other sides where one of these is up or down."] : [])].join("\n");
  const text = Object.entries(OPERATIONS).filter(([k, o]) => name ? k === name : !o.file).map(one).join("\n\n");
  if (name) return text;
  const but = (without: (o: (typeof OPERATIONS)[string]) => unknown) => new Intl.ListFormat("en").format(PLANNED.filter(op => without(OPERATIONS[op])));
  return `${text}\n\nEvery operation but ${but(o => o.scene)} also takes part (a part's name). All but ${but(o => o.whole)} take above and below (0 bottom to 1 top).`;
}

