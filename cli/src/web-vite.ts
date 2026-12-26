// Runs a game project's own Vite production build for the web, in a process of its own inside the project: config files
// and plugins expect the project to be the current folder, and Vite's environment and plugin state stay out of ours.
// web.ts starts this file, answers which names to replace in a file, and gets back what the game is made of.
import { transform } from "esbuild";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RAPIER, evidence, isCode, type Evidence } from "./web-scan.ts";

export interface ViteJob { out: string; config?: string; mode?: string; before?: string; define: boolean }
export type FromVite = { ask: string } | { done: ViteResult } | { failed: string };
/** `root`: the folder that goes to the start of the site as it is. `base`: the one with the page. `files`: made file ->
 *  source file. */
export interface ViteResult { base: string; evidence: Evidence[]; physics: string[]; files: Record<string, string>; root?: string }

// What this file uses of Vite, Rollup and Rolldown, from Vite 5 to 8.
interface Context { resolve(id: string, importer?: string, options?: { skipSelf: boolean }): Promise<{ id: string } | null> }
interface Chunk { type: "chunk"; fileName: string; isEntry: boolean; imports: string[]; moduleIds?: string[]; modules?: Record<string, unknown> }
interface Asset { type: "asset"; originalFileNames?: string[]; originalFileName?: string | null }
type Output = Record<string, Chunk | Asset>;
type Manual = Record<string, string[]> | ((id: string, meta: unknown) => string | undefined | null | void);
interface Group { name: string | ((id: string, meta: unknown) => string | undefined | null | void); test?: (id: string) => boolean; priority?: number; debugName?: string }
interface OutputOptions { dir?: string; file?: string; manualChunks?: Manual; advancedChunks?: { groups?: Group[] }; codeSplitting?: boolean | { groups?: Group[] } }
interface Bundler { output?: OutputOptions | OutputOptions[] }
interface Config { root: string; publicDir: string | false; build: { sourcemap: unknown; rollupOptions?: Bundler; rolldownOptions?: Bundler } }

const NAME = "virtual:threert-before", BEFORE = "\0" + NAME;
const plainId = (id: string) => id.split("?", 1)[0];
/** A script of the game itself: not a package, not something a plugin made up. */
const isOwn = (id: string) => !id.startsWith("\0") && !id.includes("/node_modules/") && isCode(plainId(id)) && existsSync(plainId(id));

function plugin(job: ViteJob, result: ViteResult, ask: (file: string) => Promise<Record<string, string> | undefined>) {
  let root = process.cwd(), maps = false, placed = false;
  return {
    name: "threert:web",
    // Last, as Vite empties the folder that a plugin of the project names here.
    config: { order: "post", handler: () => ({ build: { outDir: job.out } }) },
    configResolved(config: Config) {
      root = result.base = config.root; result.root = config.publicDir || undefined; maps = !!config.build.sourcemap;
      const options = config.build.rolldownOptions ?? config.build.rollupOptions;
      for (const output of [options?.output ?? []].flat()) {
        // A folder named here would win over ours.
        delete output.dir; delete output.file;
        if (job.before) keepApart(output, !!config.build.rolldownOptions);
      }
    },
    transformIndexHtml: { order: "pre", handler(html: string) {
      if (!job.before) return;
      // Vite loads a page's module scripts in their order. Comments are matched only to be passed over.
      let done = false;
      const page = html.replace(/<!--[\s\S]*?-->|<script\b[^>]*\btype\s*=\s*["']?module\b/gi, tag => {
        if (done || tag.startsWith("<!--")) return tag;
        done = placed = true;
        return `<script type="module">import ${JSON.stringify(NAME)};</script>\n${tag}`;
      });
      return page;
    } },
    resolveId: { order: "pre", async handler(this: Context, id: string, importer?: string) {
      if (id === NAME) return { id: BEFORE, moduleSideEffects: true };
      if (RAPIER.test(id) && importer && importer !== BEFORE && !/\/node_modules\/@dimforge\//.test(importer) && !result.physics.includes(id)) result.physics.push(id);
      // Our module was bundled up to the packages it shares with the game. Those are the game's own, wherever ours lives.
      if (importer !== BEFORE) return;
      const found = await this.resolve(id, join(root, "index.html"), { skipSelf: true });
      if (found || !RAPIER.test(id)) return found;
      // Some package managers keep a package's own packages out of the project's reach. So ask as each of the project's.
      const { dependencies, devDependencies } = JSON.parse(readFileSync("package.json", "utf8").replace(/^\uFEFF/, "")) as Record<string, object | undefined>;
      for (const name of Object.keys({ ...dependencies, ...devDependencies })) {
        const file = join("node_modules", name, "package.json"), theirs = existsSync(file) && await this.resolve(id, realpathSync(file), { skipSelf: true });
        if (theirs) return theirs;
      }
    } },
    // Our module asks three.js for things that only some versions have, and copes without them.
    onLog(_: string, log: { id?: string; code?: string; message: string }) { if (log.code !== "UNRESOLVED_IMPORT" && (log.id === BEFORE || log.message.includes(NAME))) return false; },
    load(id: string) { if (id === BEFORE) return { code: job.before!, moduleSideEffects: true, map: null }; },
    // After every other plugin: by now each module is plain JavaScript, whatever language it was written in.
    transform: { order: "post", async handler(code: string, id: string) {
      const file = plainId(id);
      if (id.startsWith("\0") || !isCode(file) || /[?&](url|raw|inline|worker|sharedworker)\b/.test(id)) return;
      if (isOwn(id)) result.evidence.push(await evidence(code));
      const names = job.define ? await ask(resolve(file)) : undefined;
      if (!names) return;
      const js = await transform(code, { loader: "js", define: names, sourcefile: file, sourcemap: maps ? "external" : false, charset: "utf8" });
      return { code: js.code, map: maps ? js.map : null };
    } },
    // First, as Vite then takes away the entries that only load other chunks.
    generateBundle: { order: "pre", handler(_: unknown, bundle: Output) {
      if (!job.before) return;
      if (!placed) throw new Error("No page of this Vite project has a module script, so nothing can run before the game.");
      const early = Object.values(bundle).filter(c => c.type === "chunk" && c.isEntry).map(c => ranBefore(bundle, c as Chunk)).find(id => id);
      if (early) throw new Error(`The project's chunk settings make ${early} run before our module.`);
    } },
    writeBundle(_: unknown, bundle: Output) {
      for (const [name, item] of Object.entries(bundle)) {
        const from = item.type === "asset" && (item.originalFileNames?.[0] ?? item.originalFileName);
        if (from && existsSync(resolve(root, plainId(from)))) result.files[name] = resolve(root, plainId(from));
      }
    },
  };
}

/** Chunks that the project cuts itself are loaded before the entry's own code. Ours then has to be a chunk as well, with
 *  the three.js that it needs. */
function keepApart(output: OutputOptions, rolldown: boolean) {
  const mine = "threert-before", manual = output.manualChunks, split = typeof output.codeSplitting === "object" ? output.codeSplitting : output.advancedChunks;
  const first: Group = { name: mine, test: id => id === BEFORE, priority: 1e9 };
  if (split?.groups) split.groups = [first, ...split.groups];
  else if (rolldown && typeof manual === "function") {
    // Rolldown makes one group of the function, and lets its first chunk take three.js along.
    delete output.manualChunks;
    output.codeSplitting = { groups: [first, { name: (id, meta) => manual(id, meta), debugName: "manualChunks" }] };
  } else if (typeof manual === "function") output.manualChunks = (id, meta) => id === BEFORE ? mine : manual(id, meta);
  else if (manual) output.manualChunks = { [mine]: [NAME], ...manual };
}

/** The first of the game's modules that this entry runs ahead of ours, if any. */
function ranBefore(bundle: Output, entry: Chunk): string | undefined {
  const seen = new Set<string>(), order: string[] = [];
  const visit = (name: string) => {
    const chunk = bundle[name];
    if (seen.has(name) || chunk?.type !== "chunk") return;
    seen.add(name);
    chunk.imports.forEach(visit);
    order.push(...(chunk.moduleIds ?? Object.keys(chunk.modules ?? {})));
  };
  visit(entry.fileName);
  const at = order.indexOf(BEFORE);
  // An entry without ours is no page of the game, such as a script that a plugin adds.
  return at < 0 ? undefined : order.slice(0, at).find(id => isOwn(id) && !plainId(id).endsWith(".html"));
}

async function run(job: ViteJob) {
  const waiting = new Map<string, (names?: Record<string, string>) => void>(), asked = new Map<string, Promise<Record<string, string> | undefined>>();
  process.on("message", (m: { file: string; names?: Record<string, string> }) => waiting.get(m.file)?.(m.names));
  const ask = (file: string) => {
    if (!asked.has(file)) asked.set(file, new Promise(ok => { waiting.set(file, ok); process.send!({ ask: file } satisfies FromVite); }));
    return asked.get(file)!;
  };
  const home = dirname(createRequire(join(process.cwd(), "package.json")).resolve("vite/package.json"));
  const vite = await import(pathToFileURL(join(home, "dist/node/index.js")).href) as { build(options: object): Promise<unknown> };
  const result: ViteResult = { base: process.cwd(), evidence: [], physics: [], files: {} };
  await vite.build({
    ...(job.config && { configFile: resolve(job.config) }), mode: job.mode ?? "production", base: "./", logLevel: "warn", clearScreen: false,
    plugins: [plugin(job, result, ask)], build: { outDir: job.out, emptyOutDir: true, write: true, watch: null, chunkSizeWarningLimit: 1e9 },
  });
  return result;
}

if (import.meta.main) {
  process.once("disconnect", () => process.exit(1));
  const tell = (m: FromVite) => new Promise<void>(ok => process.send!(m, () => ok()));
  process.once("message", async (job: ViteJob) => {
    // A plugin may leave timers or servers behind, so the end of the build ends the process.
    try { await tell({ done: await run(job) }); process.exit(0); }
    catch (e) { await tell({ failed: (e as Error)?.message ?? String(e) }); process.exit(1); }
  });
}
