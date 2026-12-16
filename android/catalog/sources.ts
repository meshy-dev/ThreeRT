// Node-only. Reads configured sources and per-game threert.json manifests into one roster
// shared by admission checks, plan preparation, previews and APK builds.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { TitleInput } from "./capabilities.ts";
import {
  manifestToCatalogGame,
  validateManifestSchema,
  type ThreeRTManifest,
} from "./manifest.ts";
import type { Entry } from "../tools/plan-cache.ts";

type Listing = { slug: string; title: string; input?: TitleInput; badge?: string };
export type Hosted = Entry & Listing & { shortTitle?: string; aliases?: string[] } & Record<string, any>;
type Source = { id: string; name?: string; default?: boolean; kind: string; url?: string; updated?: string; description?: string; collection?: string };
type Config = Source & { manifests?: string; catalog?: string; games?: Listing[] };
type Feed<T> = { games: T[]; supplemental?: T[]; pinned?: T[] };

function installed<T>(feed: Feed<T>): T[] {
  return [...feed.games, ...(feed.supplemental ?? []).slice(0, 1), ...(feed.pinned ?? [])];
}

export function loadCatalogManifests(dir: string): ThreeRTManifest[] {
  if (!existsSync(dir)) throw Error(`Catalog manifests folder missing: ${dir}`);
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith("."))
    .map(d => d.name)
    .sort();
  const out: ThreeRTManifest[] = [];
  for (const sub of entries) {
    const file = join(dir, sub, "threert.json");
    if (!existsSync(file)) continue;
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const problems = validateManifestSchema(raw);
    if (problems.length) {
      throw Error(`${file}:\n  ${problems.join("\n  ")}`);
    }
    const m = raw as ThreeRTManifest;
    if (m.origin?.slug && m.origin.slug !== sub) {
      throw Error(`${file}: origin.slug (${m.origin.slug}) must match folder name (${sub})`);
    }
    out.push(m);
  }
  out.sort((a, b) => (a.origin?.rank ?? 999) - (b.origin?.rank ?? 999) || a.id.localeCompare(b.id, "en"));
  return out;
}

export function readSources(root = import.meta.dirname) {
  const read = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const config: Config[] = read("sources.json").sources;
  const sources: Source[] = [];
  const games: (Listing & { source: string } & Record<string, any>)[] = [];
  const hosted: (Hosted & { source: string })[] = [];
  const manifests: ThreeRTManifest[] = [];

  for (const { manifests: manifestDir, catalog: file, games: listed = [], ...source } of config) {
    if (manifestDir) {
      const loaded = loadCatalogManifests(join(root, manifestDir));
      for (const m of loaded) {
        manifests.push(m);
        const game = manifestToCatalogGame(m, source.id) as Hosted & { source: string };
        hosted.push(game);
        games.push(game);
      }
    } else if (file) {
      const feed: Feed<Hosted> & { provider?: string; source?: string; asOf?: string } = read(file);
      source.name ??= feed.provider;
      source.url ??= feed.source;
      if (feed.asOf) {
        source.updated = new Date(feed.asOf).toLocaleDateString("en-US", {
          month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
        });
      }
      for (const entry of installed(feed)) {
        const game = { ...entry, source: source.id };
        if (game.roomRequired) game.badge = "Room required";
        hosted.push(game);
        games.push(game);
      }
    } else {
      for (const entry of listed) games.push({ ...entry, source: source.id });
    }
    sources.push(source);
  }

  const defaults = sources.filter(s => s.default);
  if (defaults.length !== 1) throw Error("catalog/sources.json needs exactly one default source");
  if (new Set(games.map(g => g.slug)).size !== games.length) throw Error("Duplicate game slug in configured sources");
  return { catalog: { provider: defaults[0].name, sources, games }, hosted, manifests };
}
