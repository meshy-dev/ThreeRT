// ThreeRT Go: the dev client. The same shell as every app, whose bundle is the launcher (a
// PocketJS app, mobile/go) and which opens `threert://<host>:<port>/` links: the QR code
// `threert dev` prints.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { esbuild } from "./bundle.ts";
import { done, fail, kib, step } from "./log.ts";
import { cli, repo, shells } from "./paths.ts";
import type { Project } from "./project.ts";
import { older } from "./shell.ts";

export const GO_ID = "dev.threert.go";

/** ThreeRT's mobile host profile for PocketJS (what the interface may use: pointer, text, IME, native text) */
export function pocketHost(): string {
  return join(cli, "pocket", "threert-mobile.host.json");
}

/** The PocketJS compiler for `dir` (its node_modules/@pocketjs/framework). Runs under Bun. */
export function pocketCompile(dir: string, config: string, host: string, out: string, name: string) {
  const fw = join(dir, "node_modules", "@pocketjs", "framework");
  if (!existsSync(join(fw, "tools", "pocket.ts"))) fail(`PocketJS is not installed in ${dir} (npm install @pocketjs/framework@0.17.0 solid-js)`);
  if (spawnSync("bun", ["--version"], { stdio: "ignore" }).status !== 0) fail("PocketJS's compiler runs on Bun: https://bun.sh");
  const work = join(out, "..", `.pocket-${name}`);
  const r = spawnSync("bun", [join(realpathSync(fw), "tools", "pocket.ts"), "compile", "--config", config, "--target", host, "--outdir", work, "--output", join(work, `${name}.pkb`)], { cwd: dir, encoding: "utf8", env: { ...process.env, THREERT_POCKET_HOST: host } });
  if (r.status !== 0) fail(`pocket compile failed:\n${r.stdout}\n${r.stderr}`);
  return { js: join(work, `${name}.js`), pak: join(work, `${name}.pak`) };
}

/** the launcher's bundle: app.js + app.pak */
export async function goBundle(): Promise<string> {
  const out = join(shells, "go");
  if (!repo) {
    if (!existsSync(join(out, "app.js"))) fail(`no ThreeRT Go bundle at ${out}`);
    return out;
  }
  const src = join(repo, "mobile", "go");
  const host = join(repo, "mobile", "cli", "pocket", "threert-mobile.host.json");
  if (older(join(out, "app.js"), join(src, "src"), join(src, "pocket.host.config.ts"), host)) {
    step("ThreeRT Go", "pocket compile");
    mkdirSync(out, { recursive: true });
    const b = pocketCompile(src, join(src, "pocket.host.config.ts"), host, out, "go");
    await esbuild.build({ entryPoints: [b.js], outfile: join(out, "app.js"), minify: true, target: "es2022", charset: "utf8", legalComments: "none", logLevel: "warning" });
    copyFileSync(b.pak, join(out, "app.pak"));
    done("ThreeRT Go bundle", kib(Number(execFileSync("stat", ["-f%z", join(out, "app.js")], { encoding: "utf8" }))));
  }
  return out;
}

/** The dev client as a project the platform builders take. */
export function goProject(): Project {
  const root = join(shells, "go-app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "threert.json"), JSON.stringify({ name: "ThreeRT Go", id: GO_ID }));
  return {
    root, name: "ThreeRT Go", id: GO_ID, version: "0.1.0", build: 1, entry: "", assets: null, orientation: "any", fps: 60, icon: null,
    ios: { bundleId: process.env.THREERT_GO_BUNDLE_ID ?? GO_ID, team: process.env.THREERT_TEAM, minimumOS: "16.0" },
    android: { package: GO_ID, minSdk: 29 },
  };
}

export const GO_PLIST = {
  CFBundleURLTypes: [{ CFBundleURLName: GO_ID, CFBundleURLSchemes: ["threert"] }],
  NSLocalNetworkUsageDescription: "ThreeRT Go loads the project you are developing from your computer on this network.",
  NSBonjourServices: ["_threert._tcp"],
  ThreeRTGo: true,
};

export async function installGo(platform: string | undefined, o: { sim: boolean }) {
  const bundle = await goBundle();
  const project = goProject();
  if (platform === "ios") {
    const ios = await import("./ios.ts");
    const b = await ios.buildIos(project, { sim: o.sim, release: true, appDir: bundle, plist: GO_PLIST });
    if (o.sim) ios.runOnSimulator(b, [], { device: process.env.THREERT_SIM });
    else ios.runOnDevice(b, []);
  } else if (platform === "android") {
    const android = await import("./android.ts");
    const b = await android.buildAndroid(project, { release: true, appDir: bundle, go: true });
    android.runAndroid(b, {});
  } else fail("threert go ios|android");
}
