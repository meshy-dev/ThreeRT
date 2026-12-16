// Inspect public Meshy Land listings against android/catalog/games/*/threert.json manifests,
// without evaluating remote game code.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadCatalogManifests } from "./sources.ts";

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
  const manifests = new Map(
    loadCatalogManifests(join(import.meta.dirname, "games"))
      .filter(m => m.origin?.slug)
      .map(m => [m.origin!.slug, m]),
  );
  const list = cards(await read(home));
  const asOf = new Date().toISOString();
  const results = [];
  for (const { slug, players } of list) {
    const manifest = manifests.get(slug);
    if (!manifest) continue;
    const info: Details = JSON.parse(await read(api + slug, 250000)).result;
    if (info?.visibility !== "public" || info.slug !== slug) throw new Error(`Not a public listing: ${slug}`);
    const version = versionOf(slug, info.playUrl);
    const engine = await inspect(info.playUrl);
    if (engine.renderer === "unity") continue;
    if (manifest.origin?.upstreamVersion && manifest.origin.upstreamVersion !== version) {
      throw new Error(`Upstream version changed for ${slug}: ${manifest.origin.upstreamVersion} -> ${version}`);
    }
    results.push({ slug, title: info.title, version, players, ...engine });
  }
  return { asOf, results };
}

if (import.meta.main) {
  const data = await discover();
  for (const g of data.results) console.log(`${g.players ?? 0}\t${g.version}\t${g.renderer}\t${g.slug}`);
}
