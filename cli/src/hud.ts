// A HUD of components (docs/HUD.md): the .tsx that threert.json names, compiled by PocketJS into a script of its own,
// with the letters and styles it uses.
//
// The HUD imports the game, and both have to mean the same objects. So **what the game's own script also imports is
// shared**: the HUD's script reads it from `globalThis.__threertGame`, which the game's script fills (`shareSource`).
// Everything else that the HUD imports belongs to it alone.
//
// PocketJS bakes the letters and styles of the files it compiles, and resolves packages from where they lie. So the
// HUD's own files are copied to a folder below the packages.
import { build, type Metafile } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

export interface HudOptions {
  /** The game's script. */
  game: string;
  /** The HUD's file. */
  hud: string;
  /** The pocket.host.json of the runtime it is for. */
  host: string;
  /** A folder with `@pocketjs/framework`, `@pocketjs/cli` and `solid-js` in its node_modules. */
  packages: string;
  /** Where it is compiled: a folder in `packages`. It is made anew. */
  work: string;
}
export interface Hud {
  /** The script and its letters, styles and pictures. */
  script: string;
  pak: string;
  /** What it has in common with the game, in the order of `__threertGame`: absolute paths, and names of packages. */
  shared: string[];
}

/** Local files and packages that a script reaches, and for each file what its import statements mean. */
async function reach(entry: string): Promise<{ files: Map<string, Map<string, string>>; packages: Set<string> }> {
  const { metafile } = await build({ entryPoints: [entry], bundle: true, write: false, metafile: true, packages: "external", format: "esm", jsx: "preserve", platform: "browser", logLevel: "silent", outdir: "out",
    loader: Object.fromEntries([".png", ".jpg", ".webp", ".svg", ".bin", ".glb", ".txt", ".css", ".wav", ".mp3", ".ogg", ".woff2"].map(e => [e, "empty" as const])) }) as { metafile: Metafile };
  const files = new Map<string, Map<string, string>>(), packages = new Set<string>();
  for (const [path, { imports }] of Object.entries(metafile.inputs)) {
    const means = new Map<string, string>();
    for (const one of imports) {
      if (one.external) packages.add(one.path);
      means.set(one.original ?? one.path, one.external ? one.path : resolve(one.path));
    }
    files.set(resolve(path), means);
  }
  return { files, packages };
}
/** PocketJS and Solid run the HUD, so they are always its own. */
const its = (name: string) => /^(solid-js|@pocketjs\/framework)(\/|$)/.test(name);

/** Splits what a HUD imports into its own files and what it shares with the game. `behind`: the game's files that this leads to. */
export async function split(game: string, hud: string): Promise<{ own: Map<string, Map<string, string>>; shared: string[]; behind: string[] }> {
  // (esbuild names a file by where it really is.)
  hud = realpathSync(hud);
  const theirs = await reach(resolve(game));
  if (theirs.files.has(hud)) throw new Error(`${relative(process.cwd(), game)} imports the HUD. The HUD imports the game, not the other way round`);
  const { files } = await reach(hud), own = new Map<string, Map<string, string>>(), shared = new Set<string>(), todo = [hud];
  for (let file = todo.pop(); file; file = todo.pop()) {
    if (own.has(file)) continue;
    const imports = files.get(file)!;
    own.set(file, imports);
    for (const to of imports.values()) {
      if (theirs.files.has(to) || (theirs.packages.has(to) && !its(to))) shared.add(to);
      else if (files.has(to)) todo.push(to);
    }
  }
  const behind = new Set<string>(), next = [...shared].filter(s => theirs.files.has(s));
  for (let file = next.pop(); file; file = next.pop()) if (!behind.has(file)) { behind.add(file); next.push(...[...theirs.files.get(file)!.values()].filter(to => theirs.files.has(to))); }
  return { own, shared: [...shared], behind: [...behind].filter(f => !/[\\/]node_modules[\\/]/.test(f)) };
}
/** The texts in the game's files. The HUD shows some of them, so the compiler has to see them for their letters. */
function strings(files: string[]): string[] {
  const out = new Set<string>(), add = (s: string) => { if (s && !/^[\w./-]+\.(png|svg)$/i.test(s)) out.add(s); };
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    if (file.endsWith(".json")) add(text);
    else if (/\.[cm]?[jt]sx?$/.test(file)) (function walk(node: ts.Node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) { if (!ts.isImportDeclaration(node.parent)) add(node.text); }
      ts.forEachChild(node, walk);
    })(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true));
  }
  return [...out];
}
/** A line for the game's own script, that gives its HUD what they share. */
export const shareSource = (shared: readonly string[]): string =>
  shared.map((what, n) => `import * as shared${n} from ${JSON.stringify(what)};\n`).join("") + `globalThis.__threertGame = [${shared.map((_, n) => `shared${n}`).join(", ")}];\n`;

/** What a HUD gets wrong about the game or about PocketJS, in its own files. */
function check(own: Iterable<string>, packages: string): string[] {
  const files = [...own].filter(f => /\.[cm]?tsx?$/.test(f)), pocket = join(packages, "node_modules/@pocketjs/framework");
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve,
    strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [],
  };
  // A HUD lies in the game's folder. PocketJS and Solid are here, not there.
  const host = ts.createCompilerHost(options);
  host.resolveModuleNameLiterals = (names, from, redirected, o) => names.map(({ text }) => ts.resolveModuleName(text, its(text) && !from.includes("/node_modules/") ? join(packages, "hud.ts") : from, o, host, undefined, redirected));
  const program = ts.createProgram([...files, join(pocket, "framework/src/jsx.d.ts"), join(pocket, "framework/compiler/app-globals.d.ts")], options, host);
  return files.flatMap(f => {
    const source = program.getSourceFile(f)!;
    return [...program.getSyntacticDiagnostics(source), ...program.getSemanticDiagnostics(source)].map(d => {
      const at = source.getLineAndCharacterOfPosition(d.start ?? 0);
      return `${relative(process.cwd(), f)}:${at.line + 1}:${at.character + 1}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
    });
  });
}

export async function compileHud(o: HudOptions): Promise<Hud> {
  const hud = realpathSync(o.hud), work = resolve(o.work), packages = resolve(o.packages), pocket = join(packages, "node_modules/@pocketjs/cli/bin.mjs");
  const missing = ["@pocketjs/cli", "@pocketjs/framework", "solid-js"].filter(p => !existsSync(join(packages, "node_modules", p)));
  if (missing.length) throw new Error(`${basename(hud)} is a HUD of components, which PocketJS compiles: add ${missing.join(", ")} to the devDependencies of ${packages}`);
  const { own, shared, behind } = await split(o.game, hud), texts = strings(behind), problems = check(own.keys(), packages);
  if (problems.length) throw new Error(problems.join("\n"));

  // The files keep their places among each other.
  const home = [...own.keys()].map(dirname).reduce((a, b) => { while (!(b + sep).startsWith(a + sep)) a = dirname(a); return a; });
  const place = (file: string) => join(work, "hud", relative(home, file)), stub = (what: string) => join(work, "shared", `${shared.indexOf(what)}.js`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "shared"), { recursive: true });
  for (const what of shared) {
    // CommonJS: names are read when they are used, as an import of the module itself would.
    writeFileSync(stub(what), `module.exports = globalThis.__threertGame[${shared.indexOf(what)}];\n`);
  }
  writeFileSync(join(work, "shared/strings.ts"), `export default ${JSON.stringify(texts)};\n`);
  const pictures = new Set<string>();
  for (const [file, imports] of own) {
    const to = place(file);
    mkdirSync(dirname(to), { recursive: true });
    let text = readFileSync(file, "utf8");
    for (const [name, means] of imports) if (shared.includes(means)) {
      const path = relative(dirname(to), stub(means)).split(sep).join("/");
      text = text.replace(new RegExp(`(\\b(?:from|import)\\s*\\(?\\s*)(["'])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\2`, "g"), (_, before: string) => `${before}${JSON.stringify(path.startsWith(".") ? path : `./${path}`)}`);
    }
    // The compiler has a check of types too. These have passed one with the game's.
    if (/\.tsx?$/.test(file)) text = `// @ts-nocheck\n${text}`;
    if (file === hud) text += `\nimport ${JSON.stringify(relative(dirname(to), join(work, "shared/strings.ts")).split(sep).join("/"))};\n`;
    writeFileSync(to, text);
    for (const [, picture] of text.matchAll(/["'`]([\w./-]+\.(?:png|svg))["'`]/g)) pictures.add(picture!);
  }
  // Pictures and the compiler's own lists go by the folder of the HUD's file.
  const from = dirname(hud), to = dirname(place(hud));
  for (const name of ["images.json", "sprites.json", "fonts.json", "pak.json"]) if (existsSync(join(from, name))) copyFileSync(join(from, name), join(to, name));
  for (const picture of pictures) {
    const folder = dirname(join(from, picture)), stem = basename(picture, extname(picture));
    if (existsSync(folder)) for (const name of readdirSync(folder)) if (name === basename(picture) || (name.startsWith(`${stem}@`) && name.endsWith(extname(picture)))) cpSync(join(folder, name), join(to, dirname(picture), name));
  }

  const host = JSON.parse(readFileSync(o.host, "utf8")) as { capabilities: string[]; cadences: number[]; display: { logicalViewports: number[][]; dynamicViewport?: { min: number[]; max: number[] } } };
  const [first] = host.display.logicalViewports, range = host.display.dynamicViewport;
  writeFileSync(join(work, "pocket.host.config.ts"), `import { defineHostConfig } from "@pocketjs/framework/host-config";
export default defineHostConfig(${JSON.stringify({
    hosts: [resolve(o.host)],
    app: {
      id: "dev.threert.hud", title: "HUD", version: "1.0.0", entry: relative(work, place(hud)).split(sep).join("/"), output: "hud", framework: "solid",
      viewport: range ? { dynamic: { default: first, min: range.min, max: range.max } } : { fixed: { logical: [first], presentation: "native" } },
      tickHz: Math.max(...host.cadences), features: host.capabilities,
    },
  }, null, 2)});\n`);
  try {
    execFileSync("bun", [pocket, "compile", "--config", join(work, "pocket.host.config.ts"), "--target", resolve(o.host), "--outdir", join(work, "out")], { cwd: work, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 << 20 });
  } catch (e) {
    const { code, stdout = "", stderr = "" } = e as { code?: string; stdout?: string; stderr?: string };
    throw new Error(code === "ENOENT" ? "PocketJS compiles a HUD with Bun, which is not installed: https://bun.sh" : `${relative(process.cwd(), hud)} does not compile:\n${`${stdout}\n${stderr}`.trim()}`);
  }
  return { script: join(work, "out/hud.js"), pak: join(work, "out/hud.pak"), shared };
}
