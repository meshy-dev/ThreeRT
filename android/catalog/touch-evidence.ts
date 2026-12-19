// A title's `touch` declaration is a claim about its page's code (android/INPUT.md), and the clients act on it: a
// phone tells the page its pointer is coarse and shows nothing of its own. So the build reads the code a title's
// verified plan names and refuses a claim the code does not back:
//
//   controls "page"    the page tests for a coarse pointer or touch: a (pointer: coarse) or (hover: none) media
//                      query, ontouchstart, TouchEvent, or a touchstart listener. navigator.maxTouchPoints alone does
//                      not count: pages use it to pick a quality, not to show controls.
//   controls "direct"  the page listens for presses (pointerdown, touchstart or mousedown).
//
// It is evidence, not proof: the skill's workflow (read the source, play it by touch) decides a declaration, and this
// stops one that was never checked. Lockdown's catalog entry once said "page" while its page had no touch controls.
//
// Only the result is kept (plan-cache.ts: never cache a publisher's code), per plan digest and declaration, so a
// build reads the network only when a title or its declaration changes.
//
//   node android/catalog/touch-evidence.ts     every shipped title, or exit 1
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entriesLock, planCache, readPlan, type Entry } from "../tools/plan-cache.ts";
import { readSources } from "./sources.ts";

const PAGE = /\(\s*(?:any-)?pointer\s*:\s*coarse\s*\)|\(\s*hover\s*:\s*none\s*\)|\bontouchstart\b|\bTouchEvent\b|["'`]touchstart["'`]/;
const DIRECT = /["'`](?:pointerdown|touchstart|mousedown)["'`]/;

export interface Evidence { slug: string; controls: string; found: string | null }

type Game = Entry & { input?: { touch?: { controls?: string } } };

async function fetchVerified(url: URL, sha256: string): Promise<string> {
  const response = await fetch(url, { redirect: "error" });
  const data = Buffer.from(await response.arrayBuffer());
  if (!response.ok) throw Error(`HTTP ${response.status} · ${url}`);
  if (createHash("sha256").update(data).digest("hex") !== sha256) throw Error(`Changed since its plan: ${url}`);
  return data.toString("utf8");
}

/** What in a title's code backs its `touch` declaration, or null. */
export async function touchEvidence(game: Game, lock: Map<string, string>, cache = join(planCache, "..", "touch-evidence")): Promise<Evidence | undefined> {
  const controls = game.input?.touch?.controls;
  if (!controls) return;
  const key = createHash("sha256").update(lock.get(game.slug) + " " + controls).digest("hex").slice(0, 32);
  const file = join(cache, key + ".json");
  try { return JSON.parse(readFileSync(file, "utf8")); } catch {}
  const plan = readPlan(game, lock);
  const pattern = controls === "direct" ? DIRECT : PAGE;
  const files: [URL, string][] = [[new URL(game.playUrl), (plan as any).html],
    ...Object.entries(plan.modules).map(([path, m]) => [new URL(path, game.playUrl), (m as any).sha256] as [URL, string])];
  // A responsive page can expose its controls entirely with a linked media
  // query. Inspect only reviewed CSS with an exact hash in this plan.
  if (controls === "page") for (const [path, file] of Object.entries(plan.files ?? {})) {
    if (file.kind === "style") files.push([new URL(path, game.playUrl), file.sha256]);
  }
  let found: string | null = null;
  for (const [url, sha] of files) {
    if (!sha) continue;
    const text = await fetchVerified(url, sha);
    const match = pattern.exec(text);
    if (match) { found = `${match[0]} in ${url.pathname.split("/").pop()}`; break; }
  }
  const evidence = { slug: game.slug, controls, found };
  mkdirSync(cache, { recursive: true });
  writeFileSync(file, JSON.stringify(evidence));
  return evidence;
}

/** Every shipped hosted title's touch claim, checked; throws naming the ones the code does not back. */
export async function checkTouchEvidence(hosted = readSources().hosted as Game[]): Promise<Evidence[]> {
  const playable = hosted.filter(g => !g.roomRequired);
  const lock = entriesLock(playable);
  const all = (await Promise.all(playable.map(g => touchEvidence(g, lock)))).filter((e): e is Evidence => !!e);
  const bad = all.filter(e => !e.found);
  if (bad.length) {
    throw Error("Touch declarations the page's code does not back (android/INPUT.md):\n" + bad.map(e =>
      `  ${e.slug}: touch.controls "${e.controls}", but the page ${e.controls === "page"
        ? "never tests for a coarse pointer or touch. Give the page touch controls, or leave touch out"
        : "listens for no presses. Declare what it really does, or leave touch out"}.`).join("\n"));
  }
  return all;
}

if (import.meta.main) {
  try {
    for (const e of await checkTouchEvidence()) console.log(`${e.slug.padEnd(34)} ${e.controls.padEnd(7)} ${e.found}`);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
