// threert.json: what a game project tells the shells about itself.
//
// One file names the app on all platforms (display name, application id,
// version), says where the game's code and files are, and declares how the
// game is played, adapted and scaled (android/INPUT.md, android/catalog/manifest.ts).
// The Android build, the iOS build and hosted catalog sources read the same
// validated contract, staged next to a standalone bundle as app.json.
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import {
  validateManifestSchema,
  type ThreeRTManifest,
  type ResolutionHeight,
} from "../../android/catalog/manifest.ts";

export type { ThreeRTManifest } from "../../android/catalog/manifest.ts";

export interface AppManifest extends ThreeRTManifest {
  build: number;
  entry: string;
  resolution: ResolutionHeight;
}

/** Every problem with a parsed threert.json, as sentences. Empty when it is valid. */
export function validateManifest(raw: unknown, root?: string): string[] {
  const isObj = !!raw && typeof raw === "object" && !Array.isArray(raw);
  const m = isObj ? (raw as Record<string, unknown>) : {};
  const isHosted = m.origin !== undefined;
  const problems = validateManifestSchema(raw, { requireBuild: !isHosted });
  if (!isObj) return problems;

  if (!isHosted && root) {
    for (const [key, kind] of [["entry", "file"], ["assets", "dir"], ["icon", "file"], ["pgo", "file"]] as const) {
      const value = m[key];
      if (value === undefined) continue;
      if (typeof value !== "string" || !value) continue;
      const path = resolve(root, value);
      const inside = relative(root, path);
      if (isAbsolute(value) || inside.startsWith("..") || isAbsolute(inside)) {
        problems.push(`${key} must stay inside the project`);
        continue;
      }
      if (!existsSync(path)) {
        problems.push(`${key} ${value} does not exist`);
        continue;
      }
      if (kind === "dir" ? !statSync(path).isDirectory() : !statSync(path).isFile()) {
        problems.push(`${key} ${value} must be a ${kind === "dir" ? "folder" : "file"}`);
      }
    }
  }
  if (typeof m.icon === "string" && !m.icon.toLowerCase().endsWith(".png")) {
    problems.push("icon must be a PNG");
  }
  return problems;
}

/** Reads and validates <root>/threert.json. Throws one error listing every problem. */
export function loadManifest(root: string): AppManifest {
  const file = join(root, "threert.json");
  if (!existsSync(file)) throw new Error(`No threert.json in ${root}. Run threert init to start a project.`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { throw new Error(`threert.json is not valid JSON: ${(e as Error).message}`); }
  const problems = validateManifest(raw, root);
  if (problems.length) throw new Error(`threert.json:\n  ${problems.join("\n  ")}`);
  const m = raw as ThreeRTManifest;
  const resolution = m.resolution ?? m.quality?.maxResolution ?? 720;
  return { ...m, build: m.build!, entry: m.entry!, resolution };
}

/** The part of the manifest the shells read at launch (staged as app.json). */
export function shellConfig(m: AppManifest) {
  return {
    name: m.name,
    id: m.id,
    version: m.version,
    build: m.build,
    resolution: m.resolution,
    input: m.input,
    ...(m.shortName ? { shortName: m.shortName } : {}),
    ...(m.limits ? { limits: m.limits } : {}),
    ...(m.controls ? { controls: m.controls } : {}),
    ...(m.guide ? { guide: m.guide } : {}),
    ...(m.companion ? { companion: m.companion } : {}),
    ...(m.quality ? { quality: m.quality } : {}),
    ...(m.trial ? { trial: m.trial } : {}),
    ...(m.cover ? { cover: m.cover } : {}),
  };
}
