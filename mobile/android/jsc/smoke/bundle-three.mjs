// Bundles three/webgpu (three r187) into one IIFE that sets globalThis.THREE, with the esbuild options ThreeRT uses
// for its own bundles (tools/build-runtime.ts: syntax + whitespace minification, no renaming).
//   node bundle-three.mjs <out.js> [node_modules dir]
// The node_modules directory defaults to the repository's; a worktree without one can point at another clone's
// (THREERT_NODE_MODULES=... or the second argument).
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const out = resolve(process.argv[2] ?? "three.webgpu.iife.js");
const candidates = [process.argv[3], process.env.THREERT_NODE_MODULES, join(import.meta.dirname, "../../../../node_modules")];
const nm = candidates.find((d) => d && existsSync(join(d, "three/package.json")) && existsSync(join(d, "esbuild/package.json")));
if (!nm) throw new Error("no node_modules with three and esbuild; pass one as the second argument");
const require = createRequire(join(nm, "noop.js"));
const { build } = require("esbuild");
const version = JSON.parse(readFileSync(join(nm, "three/package.json"), "utf8")).version;
const result = await build({
  stdin: { contents: 'import * as THREE from "three/webgpu"; globalThis.THREE = THREE;', resolveDir: nm, sourcefile: "entry.js" },
  bundle: true,
  format: "iife",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: "es2023",
  minifySyntax: true,
  minifyWhitespace: true,
  legalComments: "none",
  write: false,
  logLevel: "warning",
});
writeFileSync(out, result.outputFiles[0].contents);
console.log(`${out}: three ${version}, ${result.outputFiles[0].contents.length} bytes`);
