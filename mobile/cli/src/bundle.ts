// The app's bundle: one script (app.js) from the entry, and its assets as files beside it.
// three.js resolves to its WebGPU build for every import ("three", "three/webgpu", and the
// addons' own `import … from "three"`), so there is one copy of three.
import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BuildOptions, Plugin } from "esbuild";
import { fallbackNodePaths } from "./paths.ts";
import type { Project } from "./project.ts";

const require = createRequire(import.meta.url);
export const esbuild: typeof import("esbuild") = require("esbuild");

/** where `three` lives for this project (its own node_modules first, then the CLI's) */
export function threeDir(project: Project): string {
  // three's exports map has no "./package.json": find the directory itself
  for (const nm of [join(project.root, "node_modules"), ...fallbackNodePaths()]) {
    const d = join(nm, "three");
    if (existsSync(join(d, "build", "three.webgpu.js"))) return d;
  }
  throw new Error("three is not installed: npm install three");
}

function threePlugin(three: string): Plugin {
  const build = join(three, "build");
  return {
    name: "three-webgpu",
    setup(b) {
      b.onResolve({ filter: /^three$/ }, () => ({ path: join(build, "three.webgpu.js") }));
      b.onResolve({ filter: /^three\/webgpu$/ }, () => ({ path: join(build, "three.webgpu.js") }));
      b.onResolve({ filter: /^three\/tsl$/ }, () => ({ path: join(build, "three.tsl.js") }));
      b.onResolve({ filter: /^three\/addons\// }, (a) => ({ path: join(three, "examples", "jsm", a.path.slice("three/addons/".length)) }));
      b.onResolve({ filter: /^three\/examples\/jsm\// }, (a) => ({ path: join(three, a.path.slice("three/".length)) }));
    },
  };
}

export interface BundleOptions {
  /** minify (release builds); dev builds keep names for readable stacks */
  minify: boolean;
  /** inline source maps (dev) */
  sourcemap?: boolean;
  /** extra `define`s */
  define?: Record<string, string>;
}

export function appBuildOptions(project: Project, outfile: string, o: BundleOptions): BuildOptions {
  return {
    entryPoints: [join(project.root, project.entry)],
    outfile,
    bundle: true,
    format: "iife",
    platform: "browser",
    // JavaScriptCore on iOS 16+ and the Android engine both run ES2022 (THREERT_JS_TARGET lowers it
    // for an older engine)
    target: process.env.THREERT_JS_TARGET ?? "es2022",
    minify: o.minify,
    keepNames: !o.minify,
    sourcemap: o.sourcemap ? "inline" : false,
    legalComments: "none",
    mainFields: ["module", "main"],
    nodePaths: fallbackNodePaths(),
    plugins: [threePlugin(threeDir(project))],
    define: { "process.env.NODE_ENV": JSON.stringify(o.minify ? "production" : "development"), ...(o.define ?? {}) },
    logLevel: "silent",
  };
}

/** a PocketJS app: the interface (and the game) compiled by `pocket compile` */
export const isPocket = (project: Project) => existsSync(join(project.root, "pocket.host.config.ts"));

/** which shell an app runs on: the full one (PocketJS) only when it has an interface */
export function variantFor(project: Project, appDir?: string): "full" | "lean" {
  const env = process.env.THREERT_SHELL;
  if (env === "full" || env === "lean") return env;
  const ui = appDir ? existsSync(join(appDir, "app.pak")) : isPocket(project);
  return ui ? "full" : "lean";
}

/** app.js (+ app.pak for a PocketJS app) + assets into `dir`. Returns the bundle's size. */
export async function bundleApp(project: Project, dir: string, o: BundleOptions): Promise<{ bytes: number; ms: number }> {
  const t0 = performance.now();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (project.assets) cpSync(join(project.root, project.assets), dir, { recursive: true });
  const out = join(dir, "app.js");
  if (isPocket(project)) {
    const { pocketCompile, pocketHost } = await import("./go.ts");
    const b = pocketCompile(project.root, join(project.root, "pocket.host.config.ts"), pocketHost(), join(project.root, "build", "pocket"), "app");
    await esbuild.build({ entryPoints: [b.js], outfile: out, minify: o.minify, target: process.env.THREERT_JS_TARGET ?? "es2022", charset: "utf8", legalComments: "none", logLevel: "warning" });
    copyFileSync(b.pak, join(dir, "app.pak"));
    return { bytes: statSync(out).size, ms: performance.now() - t0 };
  }
  const r = await esbuild.build(appBuildOptions(project, out, o));
  if (r.errors.length) throw new Error(r.errors.map((e) => e.text).join("\n"));
  return { bytes: statSync(out).size, ms: performance.now() - t0 };
}

/** the total size of a directory's files */
export function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? dirSize(p) : statSync(p).size;
  }
  return n;
}
