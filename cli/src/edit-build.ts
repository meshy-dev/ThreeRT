// The development build of a game with the live editor in front of it. It lands next to the ordinary desktop build and
// shares that build's native program and asset files; the game's own source files stay as they are.
import { spawn, spawnSync } from "node:child_process";
import { build, type Plugin } from "esbuild";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { APART, NAMES } from "../live-edit/names.ts";
import { REPO } from "./bundle.ts";
import { writeWhole } from "./edit-store.ts";
import { loadManifest } from "./manifest.ts";

// What the game must read from its own clock (cli/live-edit/clock.ts, `game`).
const clockFor = (names: string[]) => Object.fromEntries(names.flatMap(n => ["", "window.", "globalThis.", "self."].map(p => [p + n, "__live." + n])));
const ALL = { ...clockFor(NAMES), "Math.random": "__live.random" }, TIME_ONLY = clockFor(["performance"]);

/** three.js's renderer and ThreeRT itself keep real time, or shaders would stop compiling while the game is paused. */
export function gameNames(file: string): Record<string, string> | undefined {
  const path = file.split(sep).join("/");
  if (/\/three\/(build\/three\.core(\.min)?|src\/core\/(Clock|Timer))\.js$/.test(path)) return TIME_ONLY;
  // Up to r171 each build of three.js was one file, with THREE.Clock inside.
  if (/\/three\/build\/three\.(module|webgpu)(\.min)?\.js$/.test(path) && existsSync(file) && !existsSync(join(dirname(file), "three.core.js"))) return TIME_ONLY;
  if (/\/node_modules\/(three\/(build|src)|linkedom)\//.test(path)) return;
  const own = relative(REPO, file).split(sep).join("/");
  if (/^(webgpu\/(entry|js)|runtime|packages|path|console|renderer|cli\/live-edit\/[^/]+$|cli\/src)(\/|$)/.test(own) || /^cli\/live-edit\/[^/]+\.ts$/.test(own)) return;
  return ALL;
}

// Loaded by path: these belong to the desktop build and pull in browser types that the CLI is not checked with.
interface Bundler {
  bundleHybridEntry(entry: string, opts: { base: string; html?: string; assets?: string; out: string; bundler: "esbuild"; before?: string; define?: typeof gameNames; defaults?: unknown }): Promise<string>;
}
const tool = <T>(name: string) => import(join(REPO, "tools", name)) as Promise<T>;

/** Packages the game imports by name, found by following its own scripts. What else they import, such as textures, is left out. */
export async function packagesOf(entry: string): Promise<string[]> {
  const scriptsOnly: Plugin = { name: "scripts-only", setup(b) {
    b.onLoad({ filter: /.*/ }, ({ path }) => /\.([cm]?[jt]sx?|json)$/.test(path) ? undefined : { contents: "", loader: "empty" });
  } };
  const found = await build({ entryPoints: [entry], bundle: true, write: false, metafile: true, packages: "external", format: "esm", logLevel: "silent", plugins: [scriptsOnly] });
  return [...new Set(Object.values(found.metafile.inputs).flatMap(i => i.imports).filter(i => i.external).map(i => i.path))];
}

interface LiveGame { out: string; project: string; assets?: string; name: string }
export interface LiveBuild extends LiveGame { binary: string; runtime: string; script: string }
/** A game that runs in a browser's page. `site`: the folder with the page in it. */
export interface LivePage extends LiveGame { site: string; page: string; renderer: "webgl" | "webgpu" }

/** The escape key closes the desktop window at once. While a note is being typed it should only leave the note. */
function keepEscape(hud: string): string {
  const list = '["Escape","F6","F7","F8","F9"].includes(';
  const at = hud.indexOf(list);
  if (at < 0) return hud;
  const start = at + list.length, name = hud.slice(start, hud.indexOf(".code)", start));
  return hud.slice(0, at) + `!(${name}.code==="Escape"&&/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName))&&` + hud.slice(at);
}

export async function buildLive(opts: { project: string; out?: string; entry?: string; html?: string; assets?: string; name?: string; binary?: string }): Promise<LiveBuild> {
  const project = resolve(opts.project), manifest = existsSync(join(project, "threert.json")) ? loadManifest(project) : undefined;
  const entry = resolve(project, opts.entry ?? manifest?.entry ?? "src/main.ts"), assets = opts.assets ?? manifest?.assets, html = opts.html ?? manifest?.html;
  // Files are named from the project, and what the game asks for from the folder that its site starts from.
  const root = manifest?.root ? relative(project, resolve(project, manifest.root)).split(sep).join("/") : "";
  if (!existsSync(entry)) throw new Error(`There is no ${entry}. Name the game's entry with --entry.`);
  const { viteProject } = await tool<{ viteProject(entry: string, project: string): unknown }>("hybrid-vite.ts");
  if (viteProject(entry, project)) throw new Error("Vite builds this project, so it plays in a browser page: threert edit play --web.");
  const out = resolve(opts.out ?? join(project, ".threert", "desktop")), live = join(out, "live");
  mkdirSync(live, { recursive: true });
  // Messages of an earlier run are no assets.
  clearMessages(out);

  const physics = (await packagesOf(entry)).filter(p => /^@dimforge\/rapier3d/.test(p));
  const before = join(project, ".threert", "edit", "before.ts");
  writeWhole(before, `// Made by threert edit. Runs before the game.\n${physics.map((p, i) => `import * as physics${i} from ${JSON.stringify(p)};\n`).join("")}` +
    `import { live } from ${JSON.stringify(join(REPO, "cli/live-edit/main.ts"))};\nlive.start({ physics: [${physics.map((_, i) => "physics" + i).join(", ")}]${root && `, site: { root: ${JSON.stringify(root)} }`} });\n`);
  const { bundleHybridEntry } = await tool<Bundler>("hybrid-entry.ts");
  const [source, runtime, hud] = await Promise.all([
    bundleHybridEntry(entry, { base: join(project, root), html: html && resolve(project, html), assets: assets && resolve(project, assets), out, bundler: "esbuild", before, define: gameNames, defaults: manifest?.hybrid }),
    bundleOf("webgpu/js/index.ts", "neutral", "es2022"), bundleOf("webgpu/entry/hud.ts", "browser", "es2020"),
  ]);
  writeWhole(join(out, "live.js"), source);
  writeWhole(join(live, "runtime.js"), runtime);
  writeWhole(join(live, "hud.js"), keepEscape(hud));
  return { out, binary: opts.binary ?? join(out, process.platform === "win32" ? "threert-hybrid.exe" : "threert-hybrid"), runtime: join(live, "runtime.js"), script: join(out, "live.js"), project, assets, name: opts.name ?? manifest?.name ?? "Game" };
}

/** Whether a game with a threert.json plays in a page all the same: Vite builds it, or it draws with WebGL. */
export async function needsPage(project: string): Promise<boolean> {
  const { viteProject } = await tool<{ viteProject(entry: string, project: string): unknown }>("hybrid-vite.ts"), { rendererIn } = await import("./web.ts");
  return !!viteProject(resolve(project, loadManifest(project).entry ?? "src/main.ts"), project) || await rendererIn(project) === "webgl";
}

/** The same for a game that runs in a browser's page, with whichever renderer of three.js it makes. */
export async function buildLivePage(opts: { project: string; out?: string; entry?: string; html?: string; assets?: string; name?: string }): Promise<LivePage> {
  const { buildWeb } = await import("./web.ts"), project = resolve(opts.project), out = resolve(opts.out ?? join(project, ".threert", "page")), before = join(project, ".threert", "edit", "page.ts");
  const { page, renderer } = await buildWeb({ project, out, entry: opts.entry, html: opts.html, assets: opts.assets, define: gameNames, apart: APART, before({ physics, root }) {
    writeWhole(before, `// Made by threert edit. Runs before the game.\n${physics.map((p, i) => `import * as physics${i} from ${JSON.stringify(p)};\n`).join("")}` +
      `import { live } from ${JSON.stringify(join(REPO, "cli/live-edit/main.ts"))};\n` +
      `live.start({ physics: [${physics.map((_, i) => "physics" + i).join(", ")}], site: { root: ${JSON.stringify(root)}, files: JSON.parse("__THREERT_FILES__"), page: "__THREERT_PAGE__" } });\n`);
    return before;
  } });
  return { out, site: out, page, renderer, project, name: opts.name ?? basename(project) };
}

export async function bundleOf(file: string, platform: "neutral" | "browser", target: string) {
  const result = await build({ entryPoints: [join(REPO, file)], bundle: true, format: "iife", platform, target, minify: true, legalComments: "none", write: false, logLevel: "warning" });
  return result.outputFiles[0].text;
}

/** A page of the tool's own, without the editor in it. */
export async function bundlePlain(entry: string, base: string, out: string): Promise<string> {
  const { bundleHybridEntry } = await tool<Bundler>("hybrid-entry.ts");
  mkdirSync(out, { recursive: true });
  return bundleHybridEntry(entry, { base, out, bundler: "esbuild" });
}

export function clearMessages(out: string) {
  const dir = join(out, "_assets");
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.startsWith("11fe".repeat(12)) || f.endsWith(".tmp")) rmSync(join(dir, f));
}

/** The native program, built once. On macOS it needs the right to compile JavaScript, or games run 20 times slower. */
export async function ensureHost(b: LiveBuild, project: string) {
  if (existsSync(b.binary)) return;
  console.log("Building the native host. This happens once and takes a few minutes.");
  const run = (cmd: string, args: string[]) => new Promise<void>((done, fail) => {
    spawn(cmd, args, { cwd: REPO, stdio: "inherit" }).on("exit", code => code === 0 ? done() : fail(new Error(`${cmd} failed`)));
  });
  await run(process.execPath, [join(REPO, "cli/threert.ts"), "build", "--renderer", "hybrid", "--project", project, "--out", b.out, "--no-edits"]);
  sign(b.binary);
}

export function sign(binary: string) {
  if (process.platform !== "darwin") return;
  const rights = join(REPO, "cli/live-edit/jit.entitlements");
  const r = spawnSync("codesign", ["--force", "--sign", "-", "--entitlements", rights, binary], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("codesign failed: " + r.stderr);
}

