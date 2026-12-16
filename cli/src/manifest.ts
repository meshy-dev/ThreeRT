// threert.json: what a game project tells the shells about itself.
//
// One file names the app on both platforms (display name, application id,
// version), says where the game's code and files are, and declares how the
// game is played (android/INPUT.md). The Android build and the iOS build read
// the same validated copy, staged next to the bundle as app.json.
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import { validateInput, type TitleInput } from "../../android/catalog/capabilities.ts";

export interface AppManifest {
  /** Shown under the icon and in the loading card. */
  name: string;
  /** Android applicationId and iOS bundle identifier: reverse-DNS, lowercase. */
  id: string;
  /** Marketing version, e.g. 1.0.0 (versionName / CFBundleShortVersionString). */
  version: string;
  /** Monotonic build number (versionCode / CFBundleVersion). */
  build: number;
  /** The game's entry module, bundled into one script. */
  entry: string;
  /** A folder copied as-is beside the bundle; the game fetches its files by relative URL. */
  assets?: string;
  /** A square PNG, at least 512 px. Without one the app uses the ThreeRT mark. */
  icon?: string;
  /** Height in pixels of the image the game draws, 540 to 1080. The shell scales it to the screen. */
  resolution: number;
  /** How the game can be played and what each way needs (android/INPUT.md). */
  input: TitleInput;
}

const ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const VERSION = /^\d+(\.\d+){0,2}$/;
const RESOLUTIONS = [540, 720, 900, 1080];

/** Every problem with a parsed threert.json, as sentences. Empty when it is valid. */
export function validateManifest(raw: unknown, root: string): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["threert.json must be an object"];
  const m = raw as Record<string, unknown>;
  const problems: string[] = [];
  const known = new Set(["$schema", "name", "id", "version", "build", "entry", "assets", "icon", "resolution", "input"]);
  for (const key of Object.keys(m)) if (!known.has(key)) problems.push(`unknown field ${key}`);
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > 30) problems.push("name must be 1 to 30 characters");
  if (typeof m.id !== "string" || !ID.test(m.id) || m.id.length > 150)
    problems.push("id must be a lowercase reverse-DNS name such as com.example.mygame (letters, digits and _; each part starts with a letter)");
  else if (m.id.startsWith("dev.threert.")) problems.push("id dev.threert.* belongs to ThreeRT's own apps; use your own domain");
  if (typeof m.version !== "string" || !VERSION.test(m.version)) problems.push("version must look like 1, 1.2 or 1.2.3");
  if (!Number.isInteger(m.build) || (m.build as number) < 1 || (m.build as number) > 2100000000) problems.push("build must be a whole number from 1");
  if (m.resolution !== undefined && !RESOLUTIONS.includes(m.resolution as number)) problems.push(`resolution must be one of ${RESOLUTIONS.join(", ")}`);
  for (const [key, kind] of [["entry", "file"], ["assets", "dir"], ["icon", "file"]] as const) {
    const value = m[key];
    if (value === undefined && key !== "entry") continue;
    if (typeof value !== "string" || !value) { problems.push(`${key} must be a path inside the project`); continue; }
    const path = resolve(root, value);
    const inside = relative(root, path);
    if (isAbsolute(value) || inside.startsWith("..") || isAbsolute(inside)) { problems.push(`${key} must stay inside the project`); continue; }
    if (!existsSync(path)) { problems.push(`${key} ${value} does not exist`); continue; }
    if (kind === "dir" ? !statSync(path).isDirectory() : !statSync(path).isFile()) problems.push(`${key} ${value} must be a ${kind === "dir" ? "folder" : "file"}`);
  }
  if (typeof m.icon === "string" && !m.icon.toLowerCase().endsWith(".png")) problems.push("icon must be a PNG");
  problems.push(...validateInput(m.input, "input"));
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
  const m = raw as AppManifest;
  return { ...m, resolution: m.resolution ?? 720 };
}

/** The part of the manifest the shells read at launch (staged as app.json). */
export function shellConfig(m: AppManifest) {
  return { name: m.name, id: m.id, version: m.version, build: m.build, resolution: m.resolution, input: m.input };
}
