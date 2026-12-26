// The saved edits in an ordinary build: a module that runs before the game and puts them on it (editor/release/player.ts).
// It has the lists of operations and what applies them, and nothing of the editor.
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { REPO } from "../../cli/src/bundle.ts";
import { packagesOf } from "../tool/build.ts";
import { readGLB } from "../asset/glb.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { evaluate, type Step } from "../asset/plan.ts";
import { Store, writeWhole } from "../asset/store.ts";

interface Saved { key: string; steps: Step[]; made?: string }
/** `parts`: the files that the steps take parts from, as base64. */
interface Edits { assets: Saved[]; parts: Record<string, string> }

/** The lists in force, checked: the game has nobody to tell that one of them can't be read. */
function savedEdits(project: string): Edits {
  const store = new Store(project), { keys, problems } = store.edited(), out: Saved[] = [], parts: Edits["parts"] = {};
  const stop = (what: string) => { throw new Error(`The saved edits can't go into the build. ${what}\nWith --no-edits the build leaves them out.`); };
  // Which copies the game last showed matters to the command line only.
  const broken = problems.filter(p => p.file !== "map.json");
  if (broken.length) stop(broken.map(p => p.message).join("\n"));
  for (const key of keys.sort()) {
    const { steps } = store.get(key), file = relative(project, store.file(key)), made = key.startsWith("code:");
    if (!steps.length) continue;
    if (!store.hasSource(key)) {
      if (made) stop(`${file} is for ${key}, and its source file in edits/made is gone.`);
      console.warn(`${file} is left out: there is no ${key} any more.`);
      continue;
    }
    const { bytes, model } = store.source(key), copies = new Set([undefined, ...steps.flatMap(s => [...s.on ?? [], ...s.except ?? [], ...Object.keys(s.ups ?? {})])]);
    try {
      for (const [name, bytes] of store.parts(steps)) parts[name] = Buffer.from(bytes).toString("base64");
      for (const { id, op } of steps) if (!Object.hasOwn(OPERATIONS, op)) throw new Error(`${id} is a ${op}, and there is no such operation`);
      const said = new Set<string>();
      for (const copy of copies) {
        const { model: { parts }, warnings } = evaluate(model, steps, copy);
        if (parts.some(p => p.position.some(v => !Number.isFinite(v)))) throw new Error("it breaks the surface");
        for (const w of warnings) said.add(`${file}, ${w.step}: ${w.message}`);
      }
      for (const line of said) console.warn(line);
    } catch (e) { stop(`${file} has a step that can't be done: ${(e as Error).message}.`); }
    // A whole file that the game has inside its own code comes with the game.
    const built = made && readGLB(bytes).json.asset.generator === "ThreeRT live edit";
    out.push({ key, steps, ...(built ? { made: Buffer.from(bytes).toString("base64") } : {}) });
  }
  return { assets: out, parts };
}

/** The source of that module, or undefined for a project without edits. `physics`: the physics packages that the game
 *  imports. `root`: the folder of the project that the game's site starts from. `web`: for buildWeb(), which knows where
 *  the files have gone. */
export function editsModule(project: string, options: { physics?: string[]; root?: string; web?: boolean } = {}): string | undefined {
  const edits = savedEdits(resolve(project));
  return edits.assets.length ? moduleFor(edits, options) : undefined;
}

function moduleFor({ assets, parts }: Edits, { physics = [], root = "", web = false, files = {} }: { physics?: string[]; root?: string; web?: boolean; files?: Record<string, string> }): string {
  const site = [root && `root: ${JSON.stringify(root)}`, Object.keys(files).length && `files: ${JSON.stringify(files)}`, web && `files: JSON.parse("__THREERT_FILES__"), page: "__THREERT_PAGE__"`].filter(Boolean).join(", ");
  return `// Made by threert build from the project's edits folder. Runs before the game.\n${physics.map((p, i) => `import * as physics${i} from ${JSON.stringify(p)};\n`).join("")}` +
    `import { start } from ${JSON.stringify(join(REPO, "editor/release/player.ts"))};\n` +
    `start({ physics: [${physics.map((_, i) => "physics" + i).join(", ")}], ${site && `site: { ${site} }, `}${Object.keys(parts).length ? `parts: ${JSON.stringify(parts)}, ` : ""}assets: ${JSON.stringify(assets)} });\n`;
}

/** Writes the module into the project's folder for generated files, for the `before` option of bundleHybridEntry().
 *  `base`: the folder that the game's site starts from. `vite`: the project's own Vite builds the game, with this public
 *  folder. `assets`: the folder that the build takes along from beside the page. */
export async function editsFile(project: string, entry: string, { base = project, vite, assets: beside }: { base?: string; vite?: { publicDir?: string }; assets?: string } = {}): Promise<string | undefined> {
  const edits = savedEdits(resolve(project)), { assets } = edits, file = join(project, ".threert", "edit", "release.ts");
  if (!assets.length) return;
  if (!vite) {
    const physics = (await packagesOf(entry)).filter(p => /^@dimforge\/rapier3d/.test(p));
    writeWhole(file, moduleFor(edits, { physics, root: relative(project, base).split(sep).join("/") }));
    return file;
  }
  // Vite has its public folder at the start of the site, and the physics library already inside what it makes: another
  // copy of that one would hear nothing of the game's colliders.
  const real = (path: string) => existsSync(path) ? realpathSync(path) : resolve(path), way = (a: string, b: string) => relative(real(a), real(b)).split(sep).join("/").normalize("NFC");
  const root = vite.publicDir ? way(project, vite.publicDir) : "", kept = beside && way(project, beside) + "/", files: Record<string, string> = {};
  for (const { key } of assets) {
    if (kept && key.startsWith(kept)) files[way(base, join(project, key))] = key;
    else if (!key.startsWith("code:") && !(root && key.startsWith(root + "/"))) console.warn(`The edits of ${key} may not show: Vite gives a file outside its public folder another name.`);
  }
  writeWhole(file, moduleFor(edits, { root, files }));
  return file;
}

/** What to say when a build can't have the edits yet. */
export function editsLeftOut(project: string): string | undefined {
  const store = new Store(project);
  if (existsSync(store.folder) && store.keys().some(k => store.get(k).steps.length)) return "The saved edits in edits/ are not in this build. threert build --renderer hybrid and threert build web have them.";
}
