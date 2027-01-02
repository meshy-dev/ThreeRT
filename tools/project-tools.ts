// The part of `threert` that ThreeRT for macOS carries (macos/build.ts): what makes a new project and serves one in a
// folder (cli/src/init.ts, cli/src/serve.ts). It is this repository's own files at their own places, so the client and a
// checkout build a project with the same code. Node.js runs it; the client downloads that when it is first needed
// (cli/node.json).
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");

/** What the client runs, and what these build into a game by its path. */
const ROOTS = ["cli/threert.ts", "cli/src/serve.ts", "cli/src/init.ts",
  "android/catalog/package-pad.ts", "android/catalog/package-scripts.ts",
  "runtime/js/core/requirements.ts", "webgpu/js/admission.ts", "packages/three/src/meshlet-probe.ts"];
/** What they read. */
const DATA = ["package.json", "cli/package.json", "cli/node.json", "templates/raytraced", "LICENSE"];

/** Writes them to `out`, for the platform that runs them (an `@esbuild/<platform>` package). */
export async function stageProjectTools(out: string, platform = `${process.platform}-${process.arch}`) {
  const traced = await build({
    absWorkingDir: REPO, entryPoints: ROOTS, outdir: "unused", write: false, metafile: true, bundle: true,
    platform: "node", format: "esm", logLevel: "error", external: ["esbuild", "three", "three/*"],
    // The commands that the client does not run are imported when they are.
    plugins: [{ name: "own", setup(b) { b.onResolve({ filter: /.*/ }, ({ kind, path }) => kind === "dynamic-import" ? { path, external: true } : undefined); } }],
  });
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const files = Object.keys(traced.metafile.inputs), packages = new Set<string>(["esbuild", `@esbuild/${platform}`]);
  for (const file of files) {
    const name = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
    if (name) packages.add(name);
  }
  const copy = (path: string, skip?: RegExp) => {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    cpSync(join(REPO, path), join(out, path), { recursive: true, filter: src => !skip?.test(src.slice(REPO.length)) });
  };
  for (const file of files) if (!file.startsWith("node_modules/")) copy(file);
  for (const file of DATA) copy(file, /\/(\.threert|build|node_modules)$/);
  for (const name of packages) {
    // (esbuild's own command is a second copy of the platform's.)
    if (!existsSync(join(REPO, "node_modules", name))) throw new Error(`${name} is not installed: npm ci${name.startsWith("@esbuild/") ? ` --os=${platform.split("-")[0]} --cpu=${platform.split("-")[1]}` : ""}`);
    copy(`node_modules/${name}`, /\.(map|d\.[cm]?ts)$|^\/node_modules\/esbuild\/bin$/);
  }
  // The addons are bundled into the game. three.js itself is the client's; its file is here to be found.
  for (const file of ["package.json", "LICENSE", "build/three.cjs", "examples/jsm"]) copy(`node_modules/three/${file}`);
  return { files: files.length, packages: [...packages] };
}

if (import.meta.main) console.log(await stageProjectTools(resolve(process.argv[2] ?? "out/project-tools"), process.argv[3]));
