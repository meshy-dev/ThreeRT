// Assemble the npm package (@threert/cli) from a ThreeRT checkout, so a user needs no Rust and no
// ThreeRT repository: the shells prebuilt, ThreeRT Go's bundle, the templates, the CLI bundled.
//
//   node tools/prepack.ts [--no-android]     (npm pack / npm publish run it)
//
//   shells/runtime.js                   ThreeRT's runtime
//   shells/ios/ThreeRT                  the iOS shell, arm64 device
//   shells/ios-sim/ThreeRT              the iOS shell, arm64 simulator
//   shells/android-arm64/               classes.dex, libthreert.so, libjsc.so
//   shells/go/                          ThreeRT Go's launcher (app.js, app.pak)
//   templates/                          what `threert create` copies
//   dist/threert.js                     the CLI, one file
import { cpSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const cli = resolve(import.meta.dirname, "..");
const repo = resolve(cli, "..", "..");
if (!existsSync(join(repo, "mobile", "host"))) throw new Error("prepack runs in a ThreeRT checkout");
const android = !process.argv.includes("--no-android");

// the shells (paths.ts builds into mobile/out/shells when it runs from the repo)
const { runtimeJs, iosShell } = await import("../src/shell.ts");
const { goBundle } = await import("../src/go.ts");
const { shells } = await import("../src/paths.ts");
await runtimeJs();
for (const v of ["full", "lean"] as const) {
  iosShell("ios", v);
  iosShell("ios-sim", v);
  if (android) (await import("../src/android.ts")).androidShell(v);
}
await goBundle();
const dest = join(cli, "shells");
rmSync(dest, { recursive: true, force: true });
for (const part of ["runtime.js", "ios", "ios-sim", "go", ...(android ? ["android-arm64"] : [])]) {
  cpSync(join(shells, part), join(dest, part), { recursive: true, filter: (p) => !/[/\\](classes|\.pocket[^/\\]*)([/\\]|$)/.test(p) });
}

// the templates, without what an install or a build left in them
rmSync(join(cli, "templates"), { recursive: true, force: true });
cpSync(join(repo, "mobile", "templates"), join(cli, "templates"), { recursive: true, filter: (p) => !/[/\\](node_modules|build)([/\\]|$)/.test(p) });

// the CLI in one file (its two dependencies stay npm dependencies)
execFileSync(join(repo, "node_modules", ".bin", "esbuild"), [
  join(cli, "src", "main.ts"), "--bundle", "--platform=node", "--format=esm", "--target=node22", `--outfile=${join(cli, "dist", "threert.js")}`,
  "--external:esbuild", "--external:qrcode-generator",
  "--banner:js=import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
], { stdio: "inherit" });
console.log(`@threert/cli assembled in ${cli}`);
