// The native side: ThreeRT apps built from the same scene bundles as the WebView apps
// (out/scenes/<scene>/: app.js and its assets, byte for byte), for the same harness.
//   node native.ts [--ios] [--android] [cube helmet game]   →  out/native.json (descriptors for run.ts)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildIos } from "../cli/src/ios.ts";
import { buildAndroid } from "../cli/src/android.ts";
import type { Project } from "../cli/src/project.ts";

const here = import.meta.dirname;
const args = process.argv.slice(2);
const scenes = args.filter((a) => !a.startsWith("--"));
const want = (p: string) => !args.some((a) => a === "--ios" || a === "--android") || args.includes(`--${p}`);
const out: object[] = [];
for (const scene of scenes.length ? scenes : ["cube", "helmet", "game"]) {
  const bundle = join(here, "out", "scenes", scene);
  if (!existsSync(join(bundle, "app.js"))) throw new Error(`no scene bundle at ${bundle} (node build.ts scenes)`);
  const root = join(here, "out", "native", scene);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "threert.json"), JSON.stringify({ name: `ThreeRT ${scene}`, id: `dev.threert.bench.native.${scene}` }));
  const id = `dev.threert.bench.native.${scene}`;
  const project: Project = {
    root, name: `ThreeRT ${scene}`, id, version: "1.0.0", build: 1, entry: "", assets: null, orientation: "portrait", fps: 60, icon: null,
    ios: { bundleId: id, minimumOS: "16.0" }, android: { package: id, minSdk: 29 },
  };
  if (want("ios")) {
    const b = await buildIos(project, { sim: true, release: true, appDir: bundle, plist: { ThreeRTBench: true } });
    // the download: the .app zipped as an .ipa would be
    const tmp = join(root, "ipa");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "Payload"), { recursive: true });
    execFileSync("cp", ["-R", b.app, join(tmp, "Payload")]);
    const ipa = join(root, `${scene}.ipa`);
    rmSync(ipa, { force: true });
    execFileSync("zip", ["-q", "-r", "-9", ipa, "Payload"], { cwd: tmp });
    rmSync(tmp, { recursive: true, force: true });
    out.push({ name: `ios-threert-${scene}`, platform: "ios-sim", shell: "threert", scene, id, app: b.app, download: ipa });
    console.log(`ios ${scene}: ipa ${(statSync(ipa).size / 1048576).toFixed(2)} MB`);
  }
  if (want("android")) {
    const b = await buildAndroid(project, { release: true, appDir: bundle, bench: true });
    out.push({ name: `android-threert-${scene}`, platform: "android", shell: "threert", scene, id, app: b.apk, activity: "dev.threert.Shell" });
  }
}
// merge with what an earlier run built (a subset rebuilt replaces its own entries)
const file = join(here, "out", "native.json");
const prev: { name: string }[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
const names = new Set(out.map((d) => (d as { name: string }).name));
const all = [...prev.filter((d) => !names.has(d.name)), ...out];
writeFileSync(file, JSON.stringify(all, null, 2));
console.log(`out/native.json: ${all.length} apps (${out.length} built now)`);
