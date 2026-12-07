// threert.json: what an app is (name, id, entry, assets, orientation, …).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface Project {
  root: string;
  name: string;
  /** reverse-DNS id: the iOS bundle id and the Android package unless overridden */
  id: string;
  version: string;
  /** build number (iOS CFBundleVersion, Android versionCode) */
  build: number;
  entry: string;
  /** a directory copied next to app.js (fetch("./model.glb") reads it) */
  assets: string | null;
  orientation: "portrait" | "landscape" | "any";
  fps: number;
  icon: string | null;
  ios: { bundleId: string; team?: string; minimumOS: string };
  android: { package: string; minSdk: number };
}

/** Find threert.json from `dir` upwards. */
export function findProject(dir = process.cwd()): string | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, "threert.json"))) return d;
    if (dirname(d) === d) return null;
  }
}

export function loadProject(dir = process.cwd()): Project {
  const root = findProject(dir);
  if (!root) throw new Error(`no threert.json in ${dir} or above (threert create <name> makes a project)`);
  const j = JSON.parse(readFileSync(join(root, "threert.json"), "utf8"));
  const id = String(j.id ?? "dev.threert.app");
  if (!/^[a-zA-Z][\w-]*(\.[a-zA-Z][\w-]*)+$/.test(id)) throw new Error(`threert.json: id "${id}" is not a reverse-DNS id (com.example.game)`);
  const entry = String(j.entry ?? "src/main.ts");
  if (!existsSync(join(root, entry))) throw new Error(`threert.json: entry ${entry} does not exist`);
  const assets = j.assets === null ? null : String(j.assets ?? "public");
  return {
    root,
    name: String(j.name ?? "ThreeRT App"),
    id,
    version: String(j.version ?? "1.0.0"),
    build: Number(j.build ?? 1),
    entry,
    assets: assets && existsSync(join(root, assets)) ? assets : null,
    orientation: j.orientation === "portrait" || j.orientation === "landscape" ? j.orientation : "any",
    fps: Number(j.fps ?? 60),
    icon: j.icon ? String(j.icon) : null,
    ios: { bundleId: String(j.ios?.bundleId ?? id), team: j.ios?.team, minimumOS: String(j.ios?.minimumOS ?? "16.0") },
    android: { package: String(j.android?.package ?? id.replace(/-/g, "_")), minSdk: Number(j.android?.minSdk ?? 29) },
  };
}
