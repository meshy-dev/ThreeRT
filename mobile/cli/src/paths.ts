// Where the CLI finds ThreeRT: prebuilt shells shipped with the package (shells/<target>/), or the
// ThreeRT repository it lives in (mobile/cli → the repo root), which builds them from source.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const cli = resolve(import.meta.dirname, "..");
/** the ThreeRT checkout, when the CLI runs from one (builds shells from source) */
export const repo: string | null = (() => {
  const r = resolve(cli, "..", "..");
  return existsSync(join(r, "webgpu", "js", "index.ts")) && existsSync(join(r, "mobile", "host")) ? r : null;
})();
/** prebuilt shells (npm package) or built ones (repo): <shells>/<target>/{ThreeRT|libthreert.so,…} */
export const shells = repo ? join(repo, "mobile", "out", "shells") : join(cli, "shells");

/** node_modules directories to resolve `three` from when the project has none */
export function fallbackNodePaths(): string[] {
  const out: string[] = [];
  for (let d = cli; ; d = dirname(d)) {
    if (existsSync(join(d, "node_modules"))) out.push(join(d, "node_modules"));
    if (dirname(d) === d) break;
  }
  return out;
}
