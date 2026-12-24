// threert edit: look at a game's 3D assets, change them with a list of operations, take changes back. Works without the
// game; a game that is open for editing shows every change at once.
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { Args } from "../../cli/threert.ts";
import { describe, partFacts, colorName, writeStep } from "../asset/describe.ts";
import { editOptions } from "./flags.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { allPictures } from "../asset/pictures.ts";
import { PLANNED, PlanError, allowed, shapes, type Place, type Plan, type WrittenStep } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
import { likeness } from "./likeness.ts";

export const EDIT_HELP = `threert edit: change a game's 3D assets with a list of operations

  threert edit play              play the game with the editor: press \` to pause, click an object, write a note
                                 (in a browser page with --web, for WebGLRenderer or Vite, or without a threert.json)
  threert edit list              the project's GLB assets and their edits
  threert edit show <asset>      its parts, sizes, materials, copies and edits
  threert edit ops [operation]   what the operations do, with their values and ranges
  threert edit apply <asset> --step '{"op":"flatten","where":"top"}'   add one operation
  threert edit apply <asset> --plan <file.json | ->   a whole plan: {"add":[...],"change":[...],"remove":[...]}
  threert edit set <asset> <step>.<value> <number>    change one number, like moving a slider
  threert edit replace <asset> --with <file.glb> [--part <name>]   take over what another program has made of it
  threert edit undo <asset>      back to the version before
  threert edit redo <asset>
  threert edit history <asset>   all versions
  threert edit export <asset> [--out <dir>]   write the edited GLB files (into the current folder)
  threert edit preview <asset> --out <file.png> [--copy <id>] [--turn <degrees>]   draw it (starts the desktop host without a window)
  threert edit note <asset> "make the top flatter"   have an LLM write the plan

An asset is a path in the project, or just its file name: assets/rock.glb or rock.

To change an asset in another program: export it, change the GLB there, bring it back with replace. The shape, the colours
of its vertices, its pictures and the numbers of its materials are taken over. What the other program has not changed still
follows the steps before it. A paused game shows the result at once.

Options, with the commands that take them. A command refuses all others.
  --project <dir>   the game project (default: current folder)
  --json            answers as JSON
  --copy <ids>      only these copies, such as rock#2 (default: all). A copy is known once it was clicked in the game
                    (show, apply, replace, set, note; preview takes one)
  --up <x,y,z>      which way is up, in the asset's own space (default: as the copy stands in the game, or 0,1,0)
                    (show, apply, note, preview)
  --at <x,y,z>      a spot on the surface, in the asset's own space, for "where": "click". --facing gives its direction
                    (show, apply, note)
  --with <file>     the GLB that has come back, --part <name> to take only this part from it (replace)
  --dry-run         check a change and say what it would do, without saving it (apply, replace, set, note)
  --expect <n>      fail when the asset is not at this version (all commands on an asset). A slider that the player drags
                    again right away keeps its version number.
  --note <text>     what to call the change in the history (apply, replace)
  --model <id>, --effort <level>   which model reads notes (note, play)
  --entry <file>, --html <file>, --assets <dir>, --out <dir>   what to play, when threert.json doesn't say (play)
  --web, --port <n>, --no-open     play in a browser page, on this port, without opening the browser (play)

Several programs may edit at once: a change is made to the newest version, or refused when --expect names another.
A plan applies completely or not at all. Edits are kept in the project's edits folder; asset files are never changed.
`;

export async function edit(args: Args) {
  const [, command, name, ...rest] = args._, { flags } = args;
  const str = (key: string) => { const v = flags.get(key); if (v === true) throw new Error(`--${key} needs a value`); return v; };
  const project = resolve(str("project") ?? "."), json = flags.has("json");
  if (!command || command === "help" || flags.has("help")) { console.log(EDIT_HELP); return; }
  if (!Object.hasOwn(editOptions, command)) throw new Error(`There is no threert edit ${command}. Try ${Object.keys(editOptions).join(", ")}.`);
  const takes = [...editOptions[command], "project", "json"], extra = [...flags.keys()].filter(f => !takes.includes(f));
  if (extra.length) throw new Error(`threert edit ${command} does not take ${extra.map(f => "--" + f).join(" or ")}. Nothing was done. It takes ${takes.map(f => "--" + f).join(", ")}.`);
  if (command === "ops") { console.log(json ? JSON.stringify(catalogue(), null, 1) : helpFor(name)); return; }
  if (!existsSync(project)) throw new Error(`There is no folder ${project}`);
  if (command === "play") return (await import("./run.ts")).playGame(args, project);
  const store = new Store(project), manifest = join(project, "threert.json");
  const assets = existsSync(manifest) ? (JSON.parse(readFileSync(manifest, "utf8")) as { assets?: string }).assets : undefined;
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
    say(rows, rows.map(r => `${r.key}  ·  ${r.error ?? (r.parts.join(", ") || "nothing that can be edited: " + r.skipped.join(", "))}${r.version ? `  ·  version ${r.version}: ${r.steps.join(", ") || "as the source"}` : ""}`).join("\n") || "No GLB files found.");
    return;
  }
  if (!name) throw new Error(`threert edit ${command} <asset>. See threert edit list.`);
  const key = store.resolveKey(name, assets);
  const expect = str("expect") === undefined ? undefined : Number(str("expect"));
  // Now, so that no model is asked in vain, and again when the change is saved.
  store.expect(key, expect);
  const vector = (flag: string) => {
    const v = str(flag)?.split(",").map(Number);
    if (v && (v.length !== 3 || v.some(n => !Number.isFinite(n)))) throw new Error(`--${flag} needs three numbers such as 0,1,0`);
    return v as [number, number, number] | undefined;
  };
  const place = (): Place => {
    const p = store.place(key, str("copy")?.split(",")), up = vector("up"), at = vector("at"), facing = vector("facing");
    return { ...p, ...(up ? { up, ups: undefined } : {}), ...(at ? { at, facing: facing ?? up ?? p.up } : {}) };
  };

  switch (command) {
    case "show": {
      const now = store.get(key), { model } = store.source(key), at = place(), facts = partFacts(model, at.up), lost: string[] = [];
      store.parts(now.steps, lost);
      say({ key, version: now.version, size: facts.size, parts: facts.parts, copies: now.copies, steps: now.steps, sliders: now.sliders, skipped: model.skipped, ...(lost.length ? { lost } : {}) },
        [describe({ name: key, source: model, steps: now.steps, place: at }), `Version ${now.version}${now.copies.length ? `, copies ${now.copies.map(c => c.id).join(", ")}` : ""}`,
          ...lost, ...model.skipped.map(s => "Can't be edited: " + s), ...(store.changedSource(key) ? ["The source file has changed since the first edit. The edits run on the new file."] : [])].join("\n"));
      return;
    }
    case "apply": {
      const file = str("plan"), step = str("step");
      if (!file === !step) throw new Error("Give the change as --step '{...}' or --plan <file>");
      const plan: Plan = step ? { add: [parse(step, "--step", STEP) as WrittenStep] } : parse(file === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(file!), "utf8"), file!, `{"add":[${STEP}]}`) as Plan;
      report(store.apply(key, plan, place(), "cli", str("note"), flags.has("dry-run"), expect));
      return;
    }
    case "replace": {
      const file = str("with");
      if (!file) throw new Error(`threert edit replace ${name} --with <file.glb>. Write the file to start from with threert edit export ${name} --out <dir>.`);
      if (!existsSync(resolve(file))) throw new Error(`There is no file ${resolve(file)}`);
      const other = new Uint8Array(readFileSync(resolve(file))), same = await likeness(store.pictures(key), allPictures(other));
      const done = store.replace(key, other, store.place(key, str("copy")?.split(",")), { part: str("part"), same, note: str("note") ?? `from ${basename(file)}`, dry: flags.has("dry-run"), expect });
      report(done, done.kept.length ? `The file does not have ${done.kept.join(", ")}, so ${done.kept.length === 1 ? "that stays as it is" : "those stay as they are"}.` : "");
      return;
    }
    case "set": {
      const [id, param] = (rest[0] ?? "").split("."), value = Number(rest[1]);
      if (!id || !param || rest[1] === undefined || !Number.isFinite(value)) throw new Error(`threert edit set ${name} <step>.<value> <number>, for example ${example(store, key)}`);
      if (flags.has("copy") || flags.has("dry-run")) {
        store.checkNumber(key, id, param, value);
        report(store.apply(key, { change: [{ step: id, [param]: value }] }, place(), "cli", `set ${id} ${param} ${value}`, flags.has("dry-run"), expect));
        return;
      }
      const version = store.set(key, id, param, value, "cli", expect);
      say({ key, version }, `${key} is at version ${version}: ${id} ${param} ${value}`);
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
      const files = store.handOut(key, resolve(str("out") ?? "."));
      say(files, files.map(f => `${relative(process.cwd(), f.path)}  ·  ${f.copies === "all" ? "all copies" : f.copies.join(", ")}`).join("\n"));
      return;
    }
    case "preview": {
      const out = str("out");
      if (!out?.endsWith(".png")) throw new Error("threert edit preview <asset> --out <file.png>");
      const copy = str("copy"), { up } = place();
      if (copy?.includes(",")) throw new Error(`A preview shows one copy. Name one of ${copy.split(",").join(", ")}.`);
      const { preview } = await import("./run.ts"), file = store.export(key).find(f => f.copies === "all" || !copy || f.copies.includes(copy))!;
      await preview(project, readFileSync(file.path), resolve(out), up, Number(str("turn") ?? 30));
      say({ out }, out);
      return;
    }
    case "note": {
      const text = rest.join(" ").trim();
      if (!text) throw new Error(`threert edit note ${name} "make the top flatter"`);
      const { noteWriter } = await import("./llm.ts"), writer = noteWriter({ model: str("model"), effort: str("effort") }), at = place();
      try {
        const answer = await writer.plan({ store, key, note: text, place: at });
        report(store.apply(key, answer.plan, at, "note", text, flags.has("dry-run"), expect), [answer.said, answer.plan.cannot && "Not done: " + answer.plan.cannot].filter(Boolean).join("\n"));
      } finally { writer.close(); }
      return;
    }
  }

  function report(r: ReturnType<Store["apply"]> & { kept?: string[] }, said = "") {
    const { change: c } = r, size = (v: number[]) => v.map(n => Math.round(n * 1000) / 1000).join(" × ");
    say({ key: r.key, version: r.version, changed: r.changed, steps: r.steps.map(writeStep), sliders: r.sliders, change: c, ...(r.kept ? { kept: r.kept } : {}), warnings: r.warnings }, [
      ...(said ? [said] : []),
      !r.changed ? `${r.key} stays at version ${r.version}: nothing to change` : flags.has("dry-run") ? `${r.key} would change` : `${r.key} is at version ${r.version}`,
      ...(r.changed ? [`Steps: ${r.steps.map(s => s.id).join(", ") || "none"}`, `Size: ${size(c.size.before)} → ${size(c.size.after)} m (x × y × z)`, `Triangles: ${c.triangles}, vertices ${c.verticesBefore} → ${c.vertices}`,
        `Changed parts: ${c.partsChanged.join(", ") || "none"}`, ...(r.steps.some(s => !shapes(s)) ? ["Its place in the scene is the game's to show: no file has it."] : [])] : []), ...r.warnings.map(w => `Warning, ${w.step}: ${w.message}`)].join("\n"));
  }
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

/** The catalogue as data: what an agent needs to write a plan. */
export function catalogue() {
  return Object.entries(OPERATIONS).filter(([, o]) => !o.file).map(([op, o]) => ({ op, doc: o.doc, says: o.says, where: o.where, values: Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, { ...p }])) }));
}

function helpFor(name?: string) {
  if (name && !OPERATIONS[name]) throw new Error(`There is no operation ${name}. Operations: ${PLANNED.join(", ")}.`);
  const one = ([op, o]: [string, (typeof OPERATIONS)[string]]) => [`${op}: ${o.doc}`, `  where: ${o.where.join(", ")}`,
    ...Object.entries(o.params).map(([k, p]) => `  ${k}: ${allowed(p)}, default ${p.default}. ${p.doc}`), ...(o.scene ? ["  On the command line nobody looks at it: right is the world's +x, up +y and away -z."] : [])].join("\n");
  return Object.entries(OPERATIONS).filter(([k, o]) => name ? k === name : !o.file).map(one).join("\n\n") +
    (name ? "" : "\n\nEvery operation but move also takes part (a part's name). All but finish, glow and move take above and below (0 bottom to 1 top).");
}

export { colorName, PlanError };
