// Offline APK builds consume land.json. Refresh explicitly with Node 24, without evaluating game code.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { profiles } from "./profiles.ts";

export const home = "https://meshy.land/";
const api = "https://api.meshy.ai/web/public/3d-games/games/";
type Card = { slug: string; players: number | null };
type Details = {
  slug: string; title: string; genre: string; playUrl: string; playModes: string[];
  author: { name: string }; visibility: string;
};
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function read(url: string, limit = 8 << 20): Promise<string> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
  if (!response.ok || !response.body) throw new Error(`${url}: ${response.status}`);
  let text = "";
  let size = 0;
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error(`Response too large: ${url}`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

// Flight strings can end mid-record. Only decode JSON strings; never run inline scripts from the page.
export function cards(html: string): Card[] {
  let flight = "";
  for (const m of html.matchAll(/self\.__next_f\.push\((\[1,.*?\])\)<\/script>/gs)) {
    const [, text] = JSON.parse(m[1]);
    if (typeof text === "string") flight += text;
  }
  const links = new Set(Array.from(html.matchAll(/href="\/games\/([a-z0-9-]+)"/g), m => m[1]));
  const counts = new Map<string, number | null>();
  for (const match of flight.matchAll(/\{"slug":"([a-z0-9-]+)",/g)) {
    const slug = match[1];
    if (!links.has(slug) || !slugPattern.test(slug)) continue;
    const end = recordEnd(flight, match.index);
    const data = JSON.parse(flight.slice(match.index, end));
    if (!data.genre) continue;
    const n = data.playersLast7Days ?? null;
    if (n !== null && (!Number.isSafeInteger(n) || n < 0)) throw new Error(`Invalid player count: ${slug}`);
    const prior = counts.get(slug);
    if (prior != null && n != null && prior !== n) throw new Error(`Inconsistent counts: ${slug}`);
    counts.set(slug, n ?? prior ?? null);
  }
  if (!counts.size || counts.size !== links.size) throw new Error("Incomplete catalog. Check the page format.");
  return [...counts].map(([slug, players]) => ({ slug, players })).sort((a, b) =>
    (b.players ?? -1) - (a.players ?? -1) || a.slug.localeCompare(b.slug, "en")
  );
}

// Find an object boundary, ignoring braces and escaped quotes in titles and descriptions.
function recordEnd(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === "{") depth++;
    else if (!quoted && text[i] === "}" && --depth === 0) return i + 1;
  }
  throw new Error("Incomplete game card");
}

export function versionOf(slug: string, url: string): string {
  const version = /\/(v[0-9]+)\/index\.html$/.exec(url)?.[1];
  if (!slugPattern.test(slug) || !version ||
      url !== `https://${slug}.meshy.art/landing-assets/3d-games/${slug}/${version}/index.html`) {
    throw new Error(`Unexpected public play URL for ${slug}`);
  }
  return version;
}

export function detect(js: string): "webgpu" | "webgl" | "unity" | undefined {
  if (/\bcreateUnityInstance\b/.test(js)) return "unity";
  if (!(js.includes("__THREE__") && js.includes("THREE.BufferGeometry"))) return;
  if (js.includes("THREE.WebGPURenderer")) return "webgpu";
  if (js.includes("THREE.WebGLRenderer")) return "webgl";
}

async function inspect(url: string) {
  const html = await read(url);
  const root = new URL(".", url).href;
  for (const tag of html.matchAll(/<script\b[^>]*?\ssrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    // Only the title's own scripts, never a page-wide loader or telemetry file.
    const module = new URL(tag[1], url);
    if (!module.href.startsWith(root) || !/\.m?js$/.test(module.pathname)) continue;
    const js = await read(module.href, 18 << 20);
    const renderer = detect(js);
    if (renderer) return {
      renderer,
      entry: module.href.slice(root.length),
      entrySha256: createHash("sha256").update(js).digest("hex"),
    };
  }
  throw new Error(`Unrecognized engine; review before ranking: ${url}`);
}

export async function discover() {
  const list = cards(await read(home));
  const asOf = new Date().toISOString();
  const results = [];
  const excluded = [];
  for (const { slug, players } of list) {
    if (players === null || results.length === 6) break;
    if (!(slug in profiles)) continue;
    const info: Details = JSON.parse(await read(api + slug, 250000)).result;
    if (info?.visibility !== "public" || info.slug !== slug) throw new Error(`Not a public listing: ${slug}`);
    const version = versionOf(slug, info.playUrl);
    const engine = await inspect(info.playUrl);
    if (engine.renderer === "unity") {
      excluded.push({ slug, players, reason: "unity" });
      continue;
    }
    const profile = profiles[slug];
    if (!profile || profile.version !== version || (profile.trial === "room") !== !info.playModes.includes("single-player")) {
      throw new Error(`Review controls and session requirements for ${slug} (${version}) before refreshing.`);
    }
    results.push({
      rank: results.length + 1, slug, title: info.title, author: info.author.name,
      genre: info.genre, multiplayer: info.playModes.includes("multiplayer"),
      roomRequired: !info.playModes.includes("single-player"), players,
      pageUrl: home + "games/" + slug, playUrl: info.playUrl, ...engine, ...profile,
    });
  }
  if (results.length < 6) throw new Error("Fewer than six verified titles");
  // Hand-picked versions stay independent of the changing popularity snapshot.
  const { pinned = [] } = JSON.parse(await readFile(new URL("./land.json", import.meta.url), "utf8"));
  const included = new Set(results.slice(0, 5).map(game => game.slug));
  for (const game of pinned) {
    if (included.has(game.slug)) throw new Error("Duplicate pinned title: " + game.slug);
    const profile = profiles[game.slug];
    if (!profile || profile.version !== versionOf(game.slug, game.playUrl) ||
        (profile.trial === "room") !== game.roomRequired) {
      throw new Error("Review controls and session requirements for pinned title " + game.slug);
    }
    Object.assign(game, profile);
    included.add(game.slug);
  }
  return {
    provider: "Meshy Land", source: home, asOf, metric: "playersLast7Days", listed: list.length,
    unranked: list.filter(card => card.players === null).map(card => card.slug),
    excluded,
    games: results.slice(0, 4), supplemental: results.slice(4), pinned,
  };
}

if (import.meta.main) {
  const snapshot = JSON.stringify(await discover(), null, 2) + "\n";
  if (process.argv.includes("--write")) await writeFile(new URL("./land.json", import.meta.url), snapshot);
  else process.stdout.write(snapshot);
}
