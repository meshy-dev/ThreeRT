// Any three.js game project as a folder that a browser can open, with a module of ours in front of the game.
//
// Three kinds of projects, told apart by what they are made of:
//   Vite            the project's own production build, config and plugins (web-vite.ts)
//   threert.json    or an entry: a script bundled with the project's own three.js, and the project's page
//   a plain page    index.html with scripts that a browser loads as they are: a copy of its folder
//
// The module (`before`) shares the game's three.js and its physics library, and runs to its end before the first script
// of the game. In a page that draws with WebGLRenderer it gets the ordinary three.js as "three/webgpu", and everything
// from "three/tsl" is undefined, so that no second three.js comes into the page.
import { build, formatMessages, transform, type BuildFailure, type Metafile, type Plugin } from "esbuild";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO } from "./bundle.ts";
import { loadManifest } from "./manifest.ts";
import { RAPIER, evidence, isScript, isThree, isThreeURL, loaderOf, packageVersion, rendererOf, versionIn, type Evidence, type Renderer } from "./web-scan.ts";
import type { FromVite, ViteJob, ViteResult } from "./web-vite.ts";

/** What a module in front of the game may need to know about it. */
export interface GameFacts {
  renderer: Renderer;
  /** The version of the game's three.js as far as it says, or "global" when a classic script brings a global THREE. */
  three: string;
  /** The Rapier packages that the game imports, by the names it uses. */
  physics: string[];
  /** The folder of the project that the site starts from, such as "public". Empty for the project itself. */
  root: string;
}
export interface WebBuild extends GameFacts {
  out: string;
  /** The page inside `out`. */
  page: string;
  /** Files with another path in the output than in the project: path in the output -> path in the project. */
  files: Record<string, string>;
}
type Names = (file: string) => Record<string, string> | undefined;
export interface WebOptions {
  project: string;
  out: string;
  entry?: string;
  html?: string;
  /** The folder that an entry's game loads from while it runs. Default: the one in threert.json, or what looks like such
   *  files beside the page. */
  assets?: string;
  /** Our module: its path, or what makes it for this game. It can't use await at its top level. The text
   *  __THREERT_FILES__ in a string of it becomes `files` as JSON, and __THREERT_PAGE__ becomes `page`. */
  before?: string | ((game: GameFacts) => string | undefined | Promise<string | undefined>);
  /** Names to replace in a file of the game. A copy of three.js beside the page is asked for as node_modules/three/build/…. */
  define?: Names;
  /** Put at the start of a file with replaced names that a worker may load too, where our module has not run. */
  apart?: string;
  /** Smaller scripts. A Vite project's own config decides that for itself. */
  release?: boolean;
}

const MARK = ".threert-web", ASSETS = [".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".svg", ".ktx2", ".basis", ".glb", ".gltf", ".bin", ".hdr", ".exr", ".mp3", ".ogg", ".wav", ".m4a", ".mp4", ".webm", ".json5", ".txt", ".woff", ".woff2", ".ttf", ".otf", ".wasm"];
/** Files that only a game would load, and those that may just as well be somebody's notes or settings. */
const LOADED = new Set([...ASSETS.filter(ext => ext !== ".txt"), ".aac", ".flac", ".opus", ".oga", ".fbx", ".obj", ".mtl", ".stl", ".ply", ".drc", ".dds", ".tga", ".cube", ".vox"]), TEXTS = new Set([".json", ".txt", ".css", ".csv", ".xml", ".glsl", ".vert", ".frag", ".wgsl"]);
const FILES = Object.fromEntries(ASSETS.map(ext => [ext, "file" as const]));
/** Folders with what a project's own tools have made. */
const BUILT = /^(dist|build|out)$/;
const slashes = (path: string) => path.split(sep).join("/");
const inside = (dir: string, path: string) => { const rel = relative(dir, path); return !rel || !(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)); };
const isFile = (path: string) => !!statSync(path, { throwIfNoEntry: false })?.isFile();
const clone = (from: string, to: string) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to, constants.COPYFILE_FICLONE); };

export async function buildWeb(options: WebOptions): Promise<WebBuild> {
  const asked = resolve(options.project), out = resolve(options.out);
  if (!statSync(asked, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${asked}.`);
  // Vite and esbuild name files by their real place. What is named through the same link is meant there too, and what
  // lies beside the link stays there.
  const project = realpathSync.native(asked), own = (path?: string) => path && resolve(inside(asked, resolve(asked, path)) ? project : asked, relative(asked, resolve(asked, path)));
  if (inside(out, asked) || inside(out, project)) throw new Error(`Choose a folder of its own for the web build, not ${out}: the project is in it.`);
  if (existsSync(out) && !existsSync(join(out, MARK)) && (!statSync(out).isDirectory() || readdirSync(out).length)) throw new Error(`${out} is there already, and no web build made it. Choose another --out, or empty it.`);
  mkdirSync(dirname(out), { recursive: true });
  // The last build stays in its place until this one has worked.
  const stage = mkdtempSync(join(dirname(out), ".threert-web-"));
  try {
    const { viteProject } = await import(pathToFileURL(join(REPO, "tools/hybrid-vite.ts")).href) as { viteProject(entry: string, base: string): string | undefined };
    const job: Job = { ...options, project, entry: own(options.entry), html: own(options.html), assets: own(options.assets), stage, brought: [] };
    const made = viteProject(join(project, "index.html"), project) ? await fromVite(job)
      : options.entry || existsSync(join(project, "threert.json")) ? await fromEntry(job) : await fromPage(job);
    for (const { path, contents } of job.brought) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents); }
    // An umlaut can be one character, or a letter and two dots. `files` has one spelling, whichever the disk has.
    for (const file of walk(stage)) { const from = made.files[file] ?? (made.root ? `${made.root}/${file}` : file), key = from.normalize("NFC"); if (key !== from) made.files[file] = key; }
    if (job.before) fillIn(stage, made);
    writeFileSync(join(stage, MARK), "Made by threert build web. The next build puts another folder in this one's place.\n");
    // An empty folder may have got somebody's files while this ran, and then it can't be removed.
    if (existsSync(join(out, MARK))) rmSync(out, { recursive: true }); else if (existsSync(out)) rmdirSync(out);
    renameSync(stage, out);
    return { out, ...made };
  } catch (e) {
    const { errors } = e as Partial<BuildFailure>;
    throw errors?.length ? new Error((await formatMessages(errors, { kind: "error" })).join("").trim()) : e;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** `brought`: the files that our module imports, for the output. */
interface Job extends WebOptions { stage: string; brought: { path: string; contents: Uint8Array }[] }
type Made = Omit<WebBuild, "out">;

// ---- our module ----

/** Bundles our module down to the packages that it shares with the game. `reach` says how the page names one of those:
 *  a string stays an import, code takes the import's place, and nothing brings ThreeRT's own copy in. */
async function bundleBefore(job: Job, facts: GameFacts, reach: (name: string) => string | { code: string } | undefined, format: "esm" | "iife" = "esm"): Promise<string | undefined> {
  const file = typeof job.before === "function" ? await job.before(facts) : job.before;
  if (!file) return;
  const shared: Plugin = { name: "shared", setup(b) {
    b.onResolve({ filter: /^(three(\/.*)?|(https?:\/\/.*\/)?@dimforge\/rapier.*)$/ }, ({ path, pluginData, resolveDir, kind }) => {
      if (pluginData === "own") return;
      // three/tsl would bring three/webgpu along, and with it a second set of classes in an older three.js.
      if (facts.renderer === "webgl" && path === "three/tsl") return { path, namespace: "taken", pluginData: "" };
      const found = reach(facts.renderer === "webgl" && path === "three/webgpu" ? "three" : path);
      if (typeof found === "string") return { path: found, external: true };
      return found ? { path, namespace: "taken", pluginData: found.code } : b.resolve(path, { resolveDir: path.startsWith("three") ? REPO : resolveDir, kind, pluginData: "own" });
    });
    b.onLoad({ filter: /.*/, namespace: "taken" }, ({ pluginData }) => ({ contents: pluginData || "module.exports = {};", loader: "js" }));
  } };
  const { outputFiles } = await build({
    entryPoints: [resolve(file)], outfile: join(job.stage, "threert-before.js"), write: false, bundle: true, format, platform: "browser", target: "es2022",
    // What waits lets the game's scripts go first.
    supported: { "top-level-await": false }, minify: !!job.release, legalComments: "none", charset: "utf8", logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' }, loader: FILES, assetNames: "_imports/[name]-[hash]", nodePaths: [join(REPO, "node_modules")], plugins: [shared],
  });
  const script = outputFiles.find(f => f.path.endsWith("threert-before.js"))!;
  job.brought = outputFiles.filter(f => f !== script);
  return script.text;
}

/** Puts the finished list of files and the page's name where our module asks for them, in whichever script and kind of
 *  quotes they ended up. */
function fillIn(stage: string, { files, page }: Made) {
  const [json, name] = [JSON.stringify(files), page].map(s => s.replace(/[\\"'`$<\u0080-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
  for (const file of walk(stage)) if (/\.(html?|[cm]?js)$/i.test(file)) {
    const path = join(stage, file), text = readFileSync(path, "utf8");
    if (/__THREERT_(FILES|PAGE)__/.test(text)) writeFileSync(path, text.replace(/__THREERT_(FILES|PAGE)__/g, (_, what) => what === "PAGE" ? name : json));
  }
}

/** One file of the game with the names replaced. What comes out is JavaScript. */
async function rename(file: string, names: Record<string, string>, source?: string): Promise<string> {
  const loader = loaderOf(file);
  // Only a build of a file reads tsconfig.json, which decides how class fields, decorators and JSX come out.
  if (source === undefined && loader !== "js") {
    const js = await build({ entryPoints: [file], bundle: false, write: false, platform: "neutral", target: "es2022", define: names, charset: "utf8", logLevel: "silent" });
    return js.outputFiles[0].text;
  }
  return (await transform(source ?? readFileSync(file, "utf8"), { loader, sourcefile: file, define: names, charset: "utf8", logLevel: "silent" })).code;
}

/** Every file under a folder, as paths from it. Links are followed, but not in circles. */
function* walk(dir: string, skip: (path: string, name: string) => boolean = () => false, at = "", above: string[] = []): Generator<string> {
  const here = realpathSync(join(dir, at));
  if (above.includes(here)) return;
  for (const { name } of readdirSync(here, { withFileTypes: true })) {
    const rel = at ? `${at}/${name}` : name, path = join(dir, rel), stat = statSync(path, { throwIfNoEntry: false });
    if (!stat || skip(path, name)) continue;
    if (stat.isDirectory()) yield* walk(dir, skip, rel, [...above, here]); else if (stat.isFile()) yield rel;
  }
}

/** Copies the files that a game may load while it runs from beside its page, where a development server would find them. The
 *  build may be published, so only what the game's source has the name of, or a folder of. For a text, which may just as
 *  well be somebody's settings, that is the folder it is in. */
function bring(base: string, stage: string, texts: string[], skip: (path: string, name: string) => boolean) {
  // What a script imports, or the page has as a script or a link, is in the bundle already.
  const said = texts.map(t => t.replace(/<(?:script|link)\b[^>]*>|\bimport\b(?!\s*\.)(?:\{[^{}]*\}|[^;\n{])*?["'][^"'\n]*["']|\bnew\s+URL\(\s*["'`][^"'`]*["'`]\s*,\s*import\.meta\.url\s*,?\s*\)/g, "")), has = (what: string) => said.some(t => t.includes(what));
  for (const f of walk(base, skip)) {
    const ext = extname(f).toLowerCase(), text = TEXTS.has(ext), folders = f.split("/").slice(text ? -2 : 0, -1), to = join(stage, f);
    if ((text || LOADED.has(ext)) && !existsSync(to) && (has(basename(f)) || folders.some(d => has(d + "/"))))
      for (const [name, from] of [[basename(f), join(base, f)], ...partsOf(join(base, f), base)]) clone(from, join(dirname(to), name));
  }
}

/** What never belongs in a site: packages, hidden files such as .env, the saved edits, and earlier builds of ours. */
const leftOut = (project: string) => (path: string, name: string) =>
  name === "node_modules" || name.startsWith(".") || path === join(project, "edits") || existsSync(join(path, MARK));

// ---- Vite ----

async function fromVite(job: Job): Promise<Made> {
  const { project, stage, define } = job;
  for (const key of ["entry", "html", "assets"] as const) if (job[key]) console.warn(`Vite builds ${project} as its own config says: --${key} changes nothing.`);
  let home: string;
  try { home = createRequire(join(project, "package.json")).resolve("three"); } catch { home = ""; }
  try { createRequire(join(project, "package.json")).resolve("vite/package.json"); }
  catch { throw new Error(`Vite is missing in ${project}. Install the project's packages first, for example with npm install.`); }
  const three = (home && packageVersion(home)) ?? "unknown";
  // The options of the project's own build command that change what it makes.
  const pkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8").replace(/^\uFEFF/, "")) as { scripts?: Record<string, string> };
  const command = /\bvite\s+build\b([^&|;]*)/.exec(pkg.scripts?.build ?? "")?.[1] ?? "";
  const flag = (names: string) => new RegExp(`(?:^|\\s)(?:${names})[\\s=]+["']?([^\\s"']+)`).exec(command)?.[1];

  // Our module goes into the build and has to know the game before it, which only the build can tell for sure. So take
  // what the project's source files say, and build again in the rare case that it was wrong.
  const { named: _, ...guessed } = await guess(project);
  let facts: GameFacts = { ...guessed, three };
  for (let last = false; ; last = true) {
    const before = await bundleBefore(job, facts, name => name);
    const result = await runVite(project, { out: stage, config: flag("--config|-c"), mode: flag("--mode|-m"), before, define: !!define }, define);
    const found: GameFacts = { three, renderer: rendererOf(result.evidence), physics: result.physics.sort(), root: result.root && existsSync(result.root) && inside(project, result.root) ? slashes(relative(project, result.root)) : "" };
    if (!last && before && JSON.stringify(found) !== JSON.stringify({ ...found, ...facts })) { facts = found; continue; }
    const pages = [...walk(stage)].filter(f => f.endsWith(".html")), page = pages.includes("index.html") ? "index.html" : pages[0];
    if (!page) throw new Error(`The Vite build of ${project} made no page.`);
    // Vite's development server has everything beside the page, and games written with it count on that.
    const skip = leftOut(project), texts = [...walk(project, (path, name) => skip(path, name) || BUILT.test(name))].filter(f => (isScript(f) || /\.(vue|svelte|html)$/.test(f)) && !/\.config\.\w+$/.test(f)).map(f => readFileSync(join(project, f), "utf8"));
    bring(result.base, stage, texts, (path, name) => skip(path, name) || BUILT.test(name) || path === result.root);
    return { ...found, page, files: sources(project, stage, result) };
  }
}

/** The renderer that a project's scripts name, if any does. */
export async function rendererIn(project: string): Promise<GameFacts["renderer"] | undefined> {
  const { renderer, named } = await guess(project);
  return named ? renderer : undefined;
}

async function guess(project: string): Promise<Omit<GameFacts, "three"> & { named: boolean }> {
  const all: Evidence[] = [], physics = new Set<string>(), skip = leftOut(project);
  for (const file of walk(project, (path, name) => skip(path, name) || BUILT.test(name) || /^(public|tests?)$/.test(name))) {
    if (!isScript(file) && !/\.(vue|svelte|html)$/.test(file) || statSync(join(project, file)).size > 4 << 20) continue;
    const code = readFileSync(join(project, file), "utf8");
    all.push(await evidence(code, loaderOf(file)));
    for (const [, name] of code.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)) if (RAPIER.test(name)) physics.add(name);
  }
  return { renderer: rendererOf(all), named: all.some(e => e.length), physics: [...physics].sort(), root: existsSync(join(project, "public")) ? "public" : "" };
}

function runVite(project: string, job: ViteJob, define?: Names): Promise<ViteResult> {
  return new Promise((ok, fail) => {
    const child = fork(join(import.meta.dirname, "web-vite.ts"), { cwd: project, execArgv: [], env: { ...process.env, NODE_ENV: "production" } });
    child.on("error", fail);
    child.on("exit", code => fail(new Error(`The Vite build of ${project} stopped with exit code ${code}.`)));
    child.on("message", (m: FromVite) => {
      if ("ask" in m) child.send({ file: m.ask, names: define?.(m.ask) });
      else if ("done" in m) ok(m.done);
      else fail(new Error(`The Vite build of ${project} failed: ${m.failed}`));
    });
    child.send(job);
  });
}

/** Where the files of a Vite build come from. Older versions don't say it, but a file that was only copied has the same
 *  bytes as its source. */
function sources(project: string, stage: string, { files, root, base }: ViteResult): Record<string, string> {
  const out: Record<string, string> = {}, open = new Map<string, string[]>(), sum = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  for (const file of walk(stage)) {
    if (/\.(html|css|[cm]?js|map)$/.test(file)) continue;
    // What was copied from the public folder or from beside the page has the same path there.
    const from = files[file] ?? [root, base].map(dir => dir && join(dir, file)).find(path => path && isFile(path));
    if (from) out[file] = slashes(relative(project, from));
    else open.set(String(statSync(join(stage, file)).size), [...open.get(String(statSync(join(stage, file)).size)) ?? [], file]);
  }
  if (open.size) for (const file of walk(project, (path, name) => leftOut(project)(path, name) || BUILT.test(name))) for (const made of open.get(String(statSync(join(project, file)).size)) ?? []) {
    // Of two files with the same bytes, the one whose name is still in the new name.
    if ((!out[made] || !basename(made).startsWith(basename(out[made], extname(out[made])))) && !inside(stage, join(project, file)) && sum(join(project, file)) === sum(join(stage, made))) out[made] = file;
  }
  // With a public folder, a file without an entry here counts as one from there.
  for (const [made, from] of Object.entries(out)) if (made === from && !root || from.startsWith("../")) delete out[made];
  return out;
}

// ---- pages ----

interface Tag { start: number; end: number; attributes: string; body: string; src?: string; kind: "module" | "classic" | "importmap" | "other"; waits: boolean }

function scriptsOf(html: string): Tag[] {
  const out: Tag[] = [];
  for (const m of html.matchAll(/<!--[\s\S]*?-->|<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (m[1] === undefined) continue;
    const read = (name: string) => { const v = new RegExp(`(?:^|\\s)${name}(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+)))?(?=\\s|/?$)`, "i").exec(m[1]); return v ? v[1] ?? v[2] ?? v[3] ?? "" : undefined; };
    const type = (read("type") ?? "").trim().toLowerCase(), src = read("src")?.trim().replaceAll("&amp;", "&");
    const kind = type === "module" || type === "importmap" ? type : (!type || /^(text|application)\/(x-)?(java|ecma)script$/.test(type)) && read("nomodule") === undefined ? "classic" : "other";
    out.push({ start: m.index, end: m.index + m[0].length, attributes: m[1], body: m[2], src, kind, waits: kind === "module" || !!src && (read("defer") !== undefined || read("async") !== undefined) });
  }
  return out;
}
const without = (attributes: string, name: string) => attributes.replace(new RegExp(`\\s${name}(\\s*=\\s*("[^"]*"|'[^']*'|[^\\s"'>]+))?(?=\\s|/|$)`, "gi"), "");
const deferred = (tag: Tag) => without(without(tag.attributes, "async"), "defer") + " defer";
/** The text of a script tag can't have the end of one in it. */
const inTag = (code: string) => code.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--");

/** The page to build, as a path. */
function pageOf({ project, html }: Job): string {
  if (html) { const file = resolve(project, html); if (isFile(file)) return file; throw new Error(`There is no ${file}.`); }
  if (isFile(join(project, "index.html"))) return join(project, "index.html");
  const pages = readdirSync(project).filter(f => /\.html?$/i.test(f));
  if (pages.length === 1) return join(project, pages[0]);
  throw new Error(pages.length ? `${project} has ${pages.length} pages: name one with --html.` : `${project} has no page, no threert.json and no Vite config. Name its script with --entry.`);
}

const SITE = "http://page/";

async function fromPage(job: Job): Promise<Made> {
  const { project, stage, define } = job, file = pageOf(job), dir = dirname(file), page = basename(file);
  let html = readFileSync(file, "utf8");
  const scripts = scriptsOf(html), base = new URL(/<base\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(html)?.[1] ?? "./", SITE + page).href;
  const local = (url: string) => { if (url.startsWith(SITE)) try { const path = join(dir, decodeURIComponent(new URL(url).pathname)); return inside(dir, path) && isFile(path) ? path : undefined; } catch { /* no file */ } };
  const urlOf = (path: string) => new URL(slashes(relative(dir, path)).split("/").map(encodeURIComponent).join("/"), SITE).href;

  // As a browser resolves an import: through the import map, whose keys may also be addresses.
  const map: [string, string][] = [];
  const address = (name: string, from: string) => /^(\.{0,2}\/|[a-z][a-z\d+.-]*:)/i.test(name) ? URL.parse(name, from)?.href : undefined;
  for (const tag of scripts) if (tag.kind === "importmap") try {
    for (const [name, to] of Object.entries((JSON.parse(tag.body) as { imports?: Record<string, string> }).imports ?? {})) map.push([address(name, base) ?? name, address(to, base) ?? to]);
  } catch { /* the browser can't read it either */ }
  map.sort((a, b) => b[0].length - a[0].length);
  const resolveName = (name: string, from: string) => {
    const key = address(name, from) ?? name, entry = map.find(([k]) => k === key || k.endsWith("/") && key.startsWith(k));
    return entry ? entry[1] + key.slice(entry[0].length) : address(name, from);
  };

  // Follow the page's scripts to every file of the game's own. esbuild finds the imports; nothing it makes is used.
  const own = new Map<string, string>(), all: Evidence[] = [], physics = new Set<string>(), libraries: string[] = [];
  const meet = async (path: string, code: string) => {
    if (isThree(path, code)) return void libraries.push(code);
    if (!path.includes(`${sep}node_modules${sep}`)) all.push(await evidence(code));
  };
  let named: string | undefined;
  const follow: Plugin = { name: "follow", setup(b) {
    b.onResolve({ filter: /.*/ }, ({ path, importer, namespace, kind }) => {
      if (kind === "entry-point") return;
      const to = resolveName(path, namespace === "file" && isAbsolute(importer) && importer !== file ? urlOf(importer) : base), at = to && local(to);
      if (RAPIER.test(path) || to && RAPIER.test(to)) physics.add(path);
      // three.tsl.js has no classes, and does not stand for three.js when a script imports it first.
      if (path === "three" || path === "three/webgpu" || to && isThreeURL(to) && !/three\.tsl\b/.test(to) && (!at || isThree(at, readFileSync(at, "utf8")))) named ??= /^three/.test(path) ? path : to;
      return at && isScript(at) ? { path: at } : { path, external: true };
    });
    b.onLoad({ filter: /.*/, namespace: "file" }, async ({ path }) => {
      const code = readFileSync(path, "utf8");
      own.set(path, code);
      await meet(path, code);
      return { contents: code, loader: "js" };
    });
  } };
  const scan = async (code: string) => {
    try { await build({ stdin: { contents: code, sourcefile: file, resolveDir: dir, loader: "js" }, bundle: true, write: false, format: "esm", target: "esnext", logLevel: "silent", plugins: [follow] }); }
    // A page with a script that can't be read is as good as it was, and the browser says what is wrong.
    catch (e) { for (const m of (e as BuildFailure).errors ?? []) console.warn(`${page}: ${m.location ? `${m.location.file}:${m.location.line}: ` : ""}${m.text}`); }
  };
  let library: Tag | undefined;
  for (const tag of scripts) {
    const url = tag.src === undefined ? undefined : URL.parse(tag.src, base)?.href, path = url && local(url);
    if (tag.kind === "module") { await scan(url ? `import ${JSON.stringify(url)};` : tag.body); if (!url) all.push(await evidence(tag.body)); }
    if (tag.kind !== "classic") continue;
    const code = path ? readFileSync(path, "utf8") : tag.body;
    // The three.js of a page with a global THREE. The scripts beside it add to it.
    if (!library && (url && !path ? isThreeURL(url) : isThree(path || "", code))) { library = tag; if (path) own.set(path, code); continue; }
    if (path) { own.set(path, code); await meet(path, code); } else if (!url) all.push(await evidence(code));
    if (/\bimport\s*\(/.test(code)) await scan(code);
  }

  const threeURL = named && resolveName(named, base), threeFile = threeURL && local(threeURL);
  // A page can take everything from three.webgpu.js under the name "three".
  if (threeURL && /three\.webgpu/.test(threeURL) && !all.flat().includes("WebGLRenderer")) all.push(["three/webgpu"]);
  const facts: GameFacts = {
    renderer: rendererOf(all), physics: [...physics].sort(), root: slashes(relative(project, dir)),
    three: named ? (threeFile && packageVersion(threeFile)) ?? versionIn(threeURL ?? "", libraries.join("\n")) ?? "unknown" : library ? "global" : "unknown",
  };

  /** An address as our module writes it, if the file is there. A CDN is taken at its word. */
  const written = (url: string) => !url.startsWith(SITE) ? url : local(url) ? "./" + url.slice(SITE.length) : undefined;
  const reach = (name: string) => {
    if (RAPIER.test(name)) return name;
    const main = name === "three" || name === "three/webgpu";
    if (!named || !threeURL) return main ? { code: "module.exports = globalThis.THREE;" } : name === "three/tsl" ? { code: "module.exports = globalThis.THREE.TSL ?? globalThis.TSL ?? {};" } : undefined;
    // By the very address that the game uses: under another one the browser would load a second three.js.
    if (main && address(named, base)) return written(threeURL);
    if (resolveName(name, base)) return name;
    if (main) return named;
    if (name === "three/tsl") return /three\.webgpu[^/]*$/.test(threeURL) && written(threeURL.replace(/three\.webgpu(?=[^/]*$)/, "three.tsl")) || { code: "module.exports = {};" };
    // The addons beside that three.js, which import it as "three".
    const addon = /^three\/(?:addons|examples\/jsm)\/(.+)$/.exec(name)?.[1];
    return addon && resolveName("three", base) && /\/build\/[^/]+$/.test(threeURL) ? written(new URL("../examples/jsm/" + addon, threeURL).href) : undefined;
  };
  const hasThree = !!threeURL || !!library, before = job.before && hasThree ? await bundleBefore(job, facts, reach, named ? "esm" : "iife") : undefined;
  if (!hasThree && (typeof job.before === "function" ? await job.before(facts) : job.before)) throw new Error(`${page} doesn't load a three.js of its own that could be shared: it may be inside a finished bundle. Name the game's source with --entry.`);

  // What only our module imports comes along as well.
  if (before && named) await scan(before);
  const copied = new Set(walk(dir, leftOut(project)));
  // A page may read three.js straight from node_modules. It gets the files that it names or imports, and no others.
  for (const path of own.keys()) if (inside(dir, path)) copied.add(slashes(relative(dir, path)));
  for (const text of [html, ...[...own].filter(([path]) => !path.includes(`${sep}node_modules${sep}`)).map(([, code]) => code)]) for (const [name] of text.matchAll(/\bnode_modules\/[\w@.\/-]+/g)) {
    const path = join(dir, name);
    // A name with dots can lead to every package, or out of the project.
    if (/^(\.\.|$)/.test(relative(join(dir, "node_modules"), path))) continue;
    if (isFile(path)) copied.add(slashes(relative(dir, path)));
    else if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) for (const f of walk(path)) copied.add(slashes(relative(dir, join(path, f))));
  }
  for (const f of copied) {
    // A downloaded page may have links to files of this computer, and a build is served or published. Packages are often links.
    const from = join(dir, f), real = realpathSync.native(from);
    if ([project, realpathSync.native(dir)].some(home => inside(home, real)) || real.includes(`${sep}node_modules${sep}`)) clone(from, join(stage, f));
    else { own.delete(from); console.warn(`${f} is left out: a link leads out of the project to it.`); }
  }

  // The names are replaced in what the page runs. A worker, which has none of our names, stays as it is.
  const renamed = async (path: string, code: string) => {
    // A copy of three.js counts as the package's file with its clock, unless it says that another file has that.
    const names = define?.(isThree(path, code) ? join(dir, "node_modules/three/build", /three\.core/.test(code) ? basename(path) : "three.core.js") : path);
    try { return names ? await rename(path, names, code) : code; }
    catch (e) { console.warn(`${slashes(relative(dir, path))} keeps its names: ${(e as Error).message.split("\n").slice(0, 2).join(" ")}`); return code; }
  };
  for (const [path, code] of own) {
    const js = await renamed(path, code);
    // "use strict" counts only at the very start.
    if (js !== code) writeFileSync(join(stage, relative(dir, path)), job.apart ? js.replace(/^\s*(["'])use strict\1;?|^/, s => s + job.apart) : js);
  }

  const edits: { start: number; end: number; text: string }[] = [], put = (at: number, text: string) => edits.push({ start: at, end: at, text });
  const bodies = new Map<Tag, string>();
  for (const tag of scripts) if (tag.src === undefined && (tag.kind === "module" || tag.kind === "classic")) {
    const js = await renamed(join(dir, tag === library ? "three.js" : "inline.js"), tag.body);
    bodies.set(tag, js === tag.body ? js : inTag(js));
  }
  const write = (tag: Tag, attributes = tag.attributes) => `<script${attributes}>${bodies.get(tag) ?? tag.body}</script>`;
  const replace = (tag: Tag, text: string) => edits.push({ start: tag.start, end: tag.end, text });

  if (!before) { for (const tag of bodies.keys()) if (bodies.get(tag) !== tag.body) replace(tag, write(tag)); }
  else {
    const isLocal = (tag: Tag) => tag.src === undefined || URL.parse(tag.src, base)?.href.startsWith(SITE);
    const games = scripts.filter(t => t !== library && (t.kind === "module" || t.kind === "classic" && isLocal(t)));
    const first = Math.min(...games.map(t => t.start), library && !named ? library.start : Infinity);
    if (!named) {
      // Classic scripts run where they stand: three.js, ours, then the game's. three.js doesn't wait here, or a script of
      // the game that doesn't would come before ours.
      const lib = library!;
      put(first, write(lib, without(without(lib.attributes, "async"), "defer")) + `<script>${inTag(before)}</script>`);
      replace(lib, "");
      for (const tag of games) replace(tag, write(tag));
    } else {
      // Our module can only run when the page is read, like every module. Classic scripts of the game would run earlier,
      // so they wait too: a script with "defer" keeps its place in the same queue. What waited before, modules and
      // deferred scripts, comes after all of them and in its own order, as it did. An async one has no place in it, and
      // nothing can count on it: it comes last.
      const loose = (t: Tag) => without(t.attributes, "async") !== t.attributes, classic = games.filter(t => !t.waits), waiting = games.filter(t => t.waits), end = Math.max(0, ...classic.map(t => t.end)), last = Math.max(end, ...waiting.map(t => t.end));
      const maps = scripts.filter(t => t.kind === "importmap");
      put(first, maps.map(t => write(t)).join("") + `<script type="module">${inTag(before)}</script>\n`);
      for (const tag of maps) replace(tag, "");
      let n = 0;
      for (const tag of classic) {
        let attributes = deferred(tag);
        if (tag.src === undefined) { const file = `threert-inline-${++n}.js`; writeFileSync(join(stage, file), bodies.get(tag)!); bodies.set(tag, ""); attributes += ` src="${file}"`; }
        replace(tag, write(tag, attributes));
      }
      for (const tag of waiting) {
        const text = write(tag, tag.kind === "module" ? without(tag.attributes, "async") : deferred(tag));
        if (tag.start > end && !loose(tag)) replace(tag, text); else { replace(tag, ""); put(loose(tag) ? last : end, text); }
      }
    }
  }
  // Without a change the page stays a copy, also one that isn't UTF-8.
  if (edits.length) writeFileSync(join(stage, page), apply(html, edits));
  return { ...facts, page, files: {} };
}

/** Changes a text at places of the text as it was. What goes to the same place keeps its order. */
function apply(text: string, edits: { start: number; end: number; text: string }[]): string {
  let out = "", at = 0;
  for (const e of edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.start - b.start || a.end - b.end || a.i - b.i)) { out += text.slice(at, e.start) + e.text; at = Math.max(at, e.end); }
  return out + text.slice(at);
}

// ---- an entry ----

const MINIMAL = (name: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>${name.replace(/[&<]/g, c => c === "&" ? "&amp;" : "&lt;")}</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000 } canvas { display: block }</style>
</head>
<body>
</body>
</html>
`;

async function fromEntry(job: Job): Promise<Made> {
  const { project, stage, define, release } = job, manifest = existsSync(join(project, "threert.json")) ? loadManifest(project) : undefined;
  const entry = resolve(project, job.entry ?? manifest!.entry);
  if (!isFile(entry)) throw new Error(`There is no ${entry}. Name the game's entry with --entry.`);
  if (/\.html?$/i.test(entry)) { job.html ??= entry; return fromPage(job); }
  const own = (path: string) => inside(project, path) && !path.includes(`${sep}node_modules${sep}`);
  // The project's three.js, or ThreeRT's for a project that has none.
  const three: Plugin = { name: "three", setup(b) {
    b.onResolve({ filter: /^three(\/.*)?$/ }, async ({ path, resolveDir, kind, importer, pluginData }) => {
      if (pluginData === "found") return;
      const found = await b.resolve(path, { resolveDir: resolveDir || project, kind, importer, pluginData: "found" });
      return found.errors.length ? b.resolve(path, { resolveDir: REPO, kind, pluginData: "found" }) : found;
    });
  } };
  const common = { bundle: true, format: "esm", platform: "browser", target: "es2022", metafile: true, logLevel: "silent", absWorkingDir: project, outfile: join(stage, "game.js"), assetNames: "_imports/[name]-[hash]", loader: FILES,
    define: { "process.env.NODE_ENV": release ? '"production"' : '"development"', __THREERT__: "false" } } as const;

  // The site starts at the manifest's root. Without one that is the project, or the page's folder if nothing names files.
  const index = join(project, manifest?.root ?? "", "index.html");
  const html = resolve(project, job.html ?? manifest?.html ?? (isFile(index) ? index : "index.html")), named = job.assets ?? manifest?.assets, assets = named === undefined ? undefined : resolve(project, named);
  const base = manifest?.root ? resolve(project, manifest.root) : assets || !isFile(html) || !inside(project, html) ? project : dirname(html);
  if (assets && !inside(base, assets)) throw new Error(`The assets must be inside ${base}.`);
  if (assets && !statSync(assets, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${assets}.`);

  // What the game is made of, first: our module depends on it.
  const scan = await build({ ...common, entryPoints: [entry], write: false, plugins: [three] }), all: Evidence[] = [], texts: string[] = [];
  const imports = Object.entries(scan.metafile.inputs).flatMap(([from, { imports }]) => imports.map(i => ({ ...i, from })));
  for (const name of Object.keys(scan.metafile.inputs)) { const path = resolve(project, name); if (own(path) && isScript(path)) { texts.push(readFileSync(path, "utf8")); all.push(await evidence(texts.at(-1)!, loaderOf(path))); } }
  const library = Object.keys(scan.metafile.inputs).map(name => resolve(project, name)).find(path => /[\\/]three[\\/](build|src)[\\/]/.test(path));
  const facts: GameFacts = {
    renderer: rendererOf(all), three: library && packageVersion(library) || "unknown", root: slashes(relative(project, base)),
    physics: [...new Set(imports.filter(i => i.original && RAPIER.test(i.original) && !/node_modules\/@dimforge\//.test(i.from)).map(i => i.original!))].sort(),
  };

  const physicsAt = new Map(imports.filter(i => i.original && RAPIER.test(i.original) && !i.external).map(i => [i.original!, resolve(project, i.path)]));

  const before = await bundleBefore(job, facts, name => name);
  // What a script names by its own address, which is another one in the bundle. As in Vite, a worker becomes a bundle of its
  // own beside game.js, and any other file a copy. Packages have some too, such as the decoders of three.js's loaders.
  const files: Record<string, string> = {}, workers = new Set<string>();
  const unique = (path: string) => `${basename(path, extname(path))}-${createHash("sha256").update(relative(project, path)).update(readFileSync(path)).digest("hex").slice(0, 8)}`;
  const emit = (path: string) => {
    const dir = `_imports/${unique(path)}`;
    for (const [name, from] of [[basename(path), path], ...partsOf(path, project)]) {
      clone(from, join(stage, dir, name));
      if (own(from)) files[slashes(join(dir, name))] = slashes(relative(project, from));
    }
    return `./${dir}/${basename(path)}`;
  };
  const parts = (define?: Names): Plugin => ({ name: "parts", setup(b) {
    b.onResolve({ filter: /^threert:before$/ }, () => ({ path: "before.js", namespace: "threert" }));
    // The physics that the game has, wherever a package keeps it: ours is the project's module and may not reach that.
    b.onResolve({ filter: RAPIER }, ({ path, namespace }) => namespace === "threert" && physicsAt.has(path) ? { path: physicsAt.get(path)! } : undefined);
    b.onLoad({ filter: /.*/, namespace: "threert" }, () => ({ contents: before, resolveDir: project, loader: "js" }));
    b.onLoad({ filter: /\.gltf$/i, namespace: "file" }, ({ path }) => ({ contents: `export default ${JSON.stringify(emit(path))};`, loader: "js" }));
    b.onLoad({ filter: /\.[cm]?[jt]sx?$/, namespace: "file" }, async ({ path }) => {
      const names = define?.(path), source = readFileSync(path, "utf8");
      const code = source.replace(/(\bnew\s+(?:Shared)?Worker\(\s*)?(?<!["'`])\bnew\s+URL\(\s*(["'`])(?!\/)([^"'`$:]+)\2\s*,\s*import\.meta\.url\s*,?\s*\)/g, (all, worker: string | undefined, _, url: string) => {
        const [name] = url.split(/[?#]/, 1), file = join(dirname(path), name);
        if (!isFile(file)) return all;
        if (worker) workers.add(file);
        return `${worker ?? ""}new URL(${JSON.stringify((worker ? `./${unique(file)}.js` : emit(file)) + url.slice(name.length))}, import.meta.url)`;
      });
      if (!names && code === source) return;
      return { contents: names ? await rename(path, names, code === source ? undefined : code) : code, loader: names ? "js" : loaderOf(path) };
    });
  } });
  // First, so that nothing takes the place of what the build makes.
  if (assets) for (const f of walk(assets, leftOut(project))) clone(join(assets, f), join(stage, relative(base, assets), f));
  else bring(base, stage, texts, leftOut(project));
  const shipped = { ...common, minify: !!release, keepNames: !release, legalComments: release ? "none" : "inline", charset: "utf8" } as const;
  const { metafile } = await build({ ...shipped, plugins: [parts(define), three],
    // One script and no pieces that load later: a browser would run a shared piece before our module.
    entryPoints: undefined, stdin: { contents: `${before ? 'import "threert:before";\n' : ""}import ${JSON.stringify(entry)};`, resolveDir: project, loader: "js" } });
  Object.assign(files, made(metafile, project, stage));
  // A worker keeps its names: our module has not run there. One that starts another adds it to the list.
  for (const file of workers) Object.assign(files, made((await build({ ...shipped, entryPoints: [file], outfile: join(stage, `${unique(file)}.js`), plugins: [parts(), three] })).metafile, project, stage));

  const page = pageFor(job, manifest, entry, html, Object.keys(metafile.outputs).some(name => resolve(project, name) === join(stage, "game.css")));
  return { ...facts, page, files };
}

/** The buffers and pictures that a glTF names by their place beside it, as far as they are there: name and path. */
function partsOf(model: string, top: string): [string, string][] {
  if (/\.gltf$/i.test(model)) try {
    const { buffers = [], images = [] } = JSON.parse(readFileSync(model, "utf8")) as Record<string, { uri?: string }[] | undefined>;
    return [...buffers, ...images].flatMap(({ uri }) => uri && !uri.startsWith("data:") ? [decodeURIComponent(uri)] : [])
      .map((name): [string, string] => [name, join(dirname(model), name)]).filter(([, path]) => inside(top, path) && isFile(path));
  } catch { /* the game's loader says what is wrong with it */ }
  return [];
}

/** What esbuild wrote under a new name. */
function made({ outputs }: Metafile, project: string, stage: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, { inputs }] of Object.entries(outputs)) {
    const [from] = Object.keys(inputs), path = resolve(project, name);
    if (from && !/\.(js|css|map)$/.test(name)) files[slashes(relative(stage, path))] = slashes(relative(project, resolve(project, from)));
  }
  return files;
}

/** The project's page with the bundle as its script, and the files that the page itself names. */
function pageFor(job: Job, manifest: { name: string } | undefined, entry: string, file: string, styled: boolean): string {
  const { project, stage } = job, dir = dirname(file);
  if (!isFile(file) && job.html) throw new Error(`There is no ${file}.`);
  let html = isFile(file) ? readFileSync(file, "utf8") : MINIMAL(manifest?.name ?? basename(project));
  const link = styled ? '<link rel="stylesheet" href="game.css">\n' : "", game = '<script type="module" src="game.js"></script>', edits: { start: number; end: number; text: string }[] = [];
  const at = (src?: string) => src === undefined || /^(\w+:)?\/\//.test(src) ? undefined : join(dir, src.split(/[?#]/, 1)[0]), stem = (path: string) => basename(path).replace(/\..*$/, "");
  const scripts = scriptsOf(html).filter(t => t.kind === "module" || t.kind === "classic"), files = scripts.filter(t => at(t.src));
  // A bundle with three.js and a game in it, under whatever name.
  const finished = (path: string) => { const code = isFile(path) ? readFileSync(path, "utf8") : ""; return /__THREE(_DEVTOOLS)?__/.test(code) && !isThree(path, code); };
  // The script that the page loads is the entry itself, or what the project's own build makes of it. A page's only module
  // starts the game, whatever it says. A classic script may be settings, or somebody's counter.
  const old = files.find(t => at(t.src) === entry) ?? files.find(t => stem(t.src!) === stem(entry)) ?? files.find(t => finished(at(t.src)!)) ?? files.find(t => !isFile(at(t.src)!)) ?? (scripts.length === 1 && scripts[0].kind === "module" ? scripts[0] : undefined);
  const [head, body] = [/<\/head\s*>/i, /<\/body\s*>/i].map(tag => html.search(tag)), place = old?.start ?? (body < 0 ? html.length : body);
  // Without an end of the head, the styles go to the script: ahead of the doctype they would change how the page is laid out.
  if (link) { const to = head < 0 ? place : head; edits.push({ start: to, end: to, text: link }); }
  edits.push({ start: place, end: old?.end ?? place, text: old ? game : game + "\n" });
  html = apply(html, edits);
  const copy = (name: string, from: string) => {
    if (/^([a-z][a-z\d+.-]*:|\/\/|#)/i.test(name)) return;
    let path: string;
    try { path = join(name.startsWith("/") ? dir : from, decodeURIComponent(name.split(/[?#]/, 1)[0])); } catch { return; }
    const to = join(stage, relative(dir, path));
    if (!inside(dir, path) || !isFile(path) || existsSync(to) || path === file) return;
    clone(path, to);
    if (path.endsWith(".css")) for (const [, , url] of readFileSync(path, "utf8").matchAll(/(?:url\(|@import)\s*(["']?)([^"')]+)\1/g)) copy(url, dirname(path));
  };
  for (const [, quoted, single, bare] of html.matchAll(/\s(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>`=]+))/gi)) copy(quoted ?? single ?? bare, dir);
  for (const [, , url] of html.matchAll(/url\(\s*(["']?)([^"')]+)\1/g)) copy(url, dir);
  const page = basename(file);
  writeFileSync(join(stage, page), html);
  return page;
}

// ---- a server ----

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8", cjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
  json: "application/json", map: "application/json", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8", xml: "text/xml", wasm: "application/wasm", wgsl: "text/plain; charset=utf-8", glsl: "text/plain; charset=utf-8",
  glb: "model/gltf-binary", gltf: "model/gltf+json", bin: "application/octet-stream", hdr: "image/vnd.radiance", exr: "image/x-exr", ktx2: "image/ktx2", basis: "application/octet-stream",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif", gif: "image/gif", svg: "image/svg+xml", ico: "image/x-icon",
  mp3: "audio/mpeg", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", mp4: "video/mp4", webm: "video/webm",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
};

/** Serves a folder to this computer. `on` sees every request first and returns true for the ones it answers. */
export function serveFolder(dir: string, { port = 0, on }: { port?: number; on?: (req: IncomingMessage, res: ServerResponse) => boolean } = {}): Promise<{ server: Server; port: number; url: string; close(): Promise<void> }> {
  const plain = (res: ServerResponse, status: number, headers: Record<string, string> = {}) => void res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store", ...headers }).end(`${status}\n`);
  const server = createServer((req, res) => {
    // Another site's page could reach this server under a name of its own that leads here.
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? "")) return plain(res, 403);
    if (on?.(req, res)) return;
    if (req.method !== "GET" && req.method !== "HEAD") return plain(res, 405, { allow: "GET, HEAD" });
    const file = fileFor(dir, req.url ?? "/");
    if (!file) return plain(res, 404);
    const size = statSync(file).size, headers: Record<string, string | number> = { "content-type": MIME[extname(file).slice(1).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store", "accept-ranges": "bytes" };
    // Media elements ask for parts of a file. A list of parts gets the whole file, which is allowed.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    let start = 0, end = size - 1;
    if (range && (range[1] || range[2])) {
      if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); } else start = Math.max(0, size - Number(range[2]));
      if (start > end) return plain(res, 416, { "content-range": `bytes */${size}` });
      headers["content-range"] = `bytes ${start}-${end}/${size}`;
    }
    res.writeHead(headers["content-range"] ? 206 : 200, { ...headers, "content-length": Math.max(0, end - start + 1) });
    if (req.method === "HEAD" || !size) return void res.end();
    createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
  });
  return new Promise((ok, fail) => {
    server.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "EADDRINUSE" ? new Error(`Port ${port} is busy. Pass --port <n>.`) : e));
    server.listen(port, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      ok({ server, port, url: `http://127.0.0.1:${port}/`, close: () => new Promise(done => { server.close(() => done()); server.closeAllConnections(); }) });
    });
  });
}

/** The file that an address names, if it is in the folder, also after every link on the way. */
function fileFor(dir: string, address: string): string | undefined {
  let path: string;
  try { path = decodeURIComponent(address.split(/[?#]/, 1)[0]); } catch { return; }
  if (path.endsWith("/")) path += "index.html";
  const parts = path.slice(1).split("/");
  if (!path.startsWith("/") || /[\\\0]/.test(path) || parts.some(p => !p || p.startsWith("."))) return;
  const file = join(dir, ...parts);
  return isFile(file) && inside(realpathSync(dir), realpathSync(file)) ? file : undefined;
}
