// Turns a game project into what the shells load: one classic script plus the
// project's files, staged as
//
//   game.js       the entry and everything it imports, as one IIFE
//   app.json      the validated manifest fields the shells read at launch
//   icon.png      the app icon, when the manifest names one
//   <assets>/     the manifest's asset folder, copied under the same path
//   _imports/     files the code imports directly (import url from "./x.png")
//
// The shells serve that folder at https://app.threert.local/, so a game reads
// its files with relative URLs exactly as it would on a web server.
//
// three.js is not bundled. The runtime already carries r187 (THREE, TSL and the
// native WebGPURenderer), so imports of three, three/webgpu and three/tsl read
// those globals. Addons (three/addons/..., three/examples/jsm/...) are bundled
// from this repository's own three package, the same release as the runtime.
import { build, context, type Plugin, type BuildOptions, type BuildContext } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { shellConfig, type AppManifest } from "./manifest.ts";

export const REPO = resolve(import.meta.dirname, "../..");
/** The single script the shells evaluate. Android reads assets of up to 24 MiB. */
export const MAX_SCRIPT = 16 << 20;
const GLOBALS: Record<string, string> = { "three": "THREE", "three/webgpu": "THREE", "three/tsl": "TSL" };
const FILES = [".png", ".jpg", ".jpeg", ".webp", ".ktx2", ".glb", ".gltf", ".bin", ".hdr", ".mp3", ".ogg", ".wav", ".m4a", ".json5", ".txt", ".woff2", ".ttf"];

/** Maps three.js imports onto the runtime's globals and its own addons. */
export function threeGlobals(): Plugin {
  const repoThree = createRequire(join(REPO, "package.json"));
  return {
    name: "threert-three",
    setup(b) {
      b.onResolve({ filter: /^three(\/.*)?$/ }, args => {
        const global = GLOBALS[args.path];
        if (global) return { path: global, namespace: "threert-global" };
        const addon = /^three\/(?:addons|examples\/jsm)\/(.+)$/.exec(args.path);
        if (!addon) return { errors: [{ text: `Import three.js as "three", "three/webgpu", "three/tsl" or "three/addons/…", not "${args.path}". The runtime provides three.js r187.` }] };
        try {
          const file = addon[1].endsWith(".js") ? addon[1] : addon[1] + ".js";
          return { path: repoThree.resolve(`three/examples/jsm/${file}`) };
        } catch {
          return { errors: [{ text: `three.js r187 has no addon ${addon[1]}` }] };
        }
      });
      b.onLoad({ filter: /.*/, namespace: "threert-global" }, args => ({
        contents: `if (!globalThis.${args.path}) throw new Error("This game needs the ThreeRT runtime: globalThis.${args.path} is missing");\nmodule.exports = globalThis.${args.path};`,
        loader: "js",
      }));
    },
  };
}

export interface BundleOptions {
  /** Minified, no debug names. */
  release?: boolean;
  /** Where to stage; default <project>/.threert/bundle. */
  out?: string;
}

function options(root: string, m: AppManifest, out: string, release: boolean, plugins: Plugin[] = []): BuildOptions {
  return {
    entryPoints: [resolve(root, m.entry)],
    outfile: join(out, "game.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: release,
    keepNames: !release,
    legalComments: release ? "none" : "inline",
    logLevel: "silent",
    loader: Object.fromEntries(FILES.map(ext => [ext, "file"])),
    assetNames: "_imports/[name]-[hash]",
    define: { "process.env.NODE_ENV": release ? '"production"' : '"development"', "__THREERT__": "true" },
    plugins: [threeGlobals(), ...plugins],
    absWorkingDir: root,
  };
}

function stageStatic(root: string, m: AppManifest, out: string) {
  writeFileSync(join(out, "app.json"), JSON.stringify(shellConfig(m), null, 2) + "\n");
  if (m.assets) cpSync(resolve(root, m.assets), join(out, m.assets), { recursive: true, filter: src => !src.split(/[\\/]/).pop()!.startsWith(".") });
  if (m.icon) copyFileSync(resolve(root, m.icon), join(out, "icon.png"));
}

function checkSize(out: string) {
  const size = statSync(join(out, "game.js")).size;
  if (size > MAX_SCRIPT) throw new Error(`game.js is ${(size / 1048576).toFixed(1)} MiB; the shells load scripts up to ${MAX_SCRIPT >> 20} MiB. Move data into the assets folder and fetch it.`);
  return size;
}

/** Bundles the project once and stages it. Returns the staging folder. */
export async function bundle(root: string, m: AppManifest, opts: BundleOptions = {}) {
  const out = opts.out ?? join(root, ".threert", "bundle");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  try {
    await build(options(root, m, out, !!opts.release));
  } catch (e) {
    throw new Error(formatErrors(e));
  }
  stageStatic(root, m, out);
  return { out, size: checkSize(out), files: count(out) };
}

/** Rebuilds on every change to the code (and calls back), for the dev server. */
export async function watch(root: string, m: AppManifest, out: string, changed: (error?: string) => void): Promise<BuildContext> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const report: Plugin = {
    name: "threert-report",
    setup(b) {
      b.onEnd(result => {
        if (result.errors.length) return changed(formatErrors({ errors: result.errors }));
        try { writeFileSync(join(out, "app.json"), JSON.stringify(shellConfig(m), null, 2) + "\n"); checkSize(out); changed(); }
        catch (e) { changed((e as Error).message); }
      });
    },
  };
  const ctx = await context(options(root, m, out, false, [report]));
  await ctx.watch();
  return ctx;
}

function count(dir: string): number {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) n += entry.isDirectory() ? count(join(dir, entry.name)) : 1;
  return n;
}

function formatErrors(e: unknown): string {
  const errors = (e as { errors?: { text: string; location?: { file: string; line: number; column: number } | null }[] }).errors;
  if (!errors?.length) return String((e as Error)?.message ?? e);
  return errors.map(x => x.location ? `${x.location.file}:${x.location.line}:${x.location.column}: ${x.text}` : x.text).join("\n");
}

