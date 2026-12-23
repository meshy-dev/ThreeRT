// Records where a click lands on each object of the sample game, from the running game: notes/places.json.
//   node cli/live-edit/bench/places.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildLive } from "../../src/edit-build.ts";
import { Session } from "../../src/edit-play.ts";

const repo = join(import.meta.dirname, "../../.."), project = join(repo, "cli/live-edit/sample/rock-yard");
const build = await buildLive({ project, out: join(repo, "out/places"), binary: process.env.THREERT_HYBRID_HOST ?? join(repo, "out/host/threert-hybrid") });
const s = new Session(build);
await s.start(["--frames", "100000", "--timeout", "50", "--size", "480x300"], { test: { step: 1000 / 60, seed: 1, script: [{ frame: 100, act: "pause" }] } });
while (!(await s.do("clock")).paused) await new Promise(r => setTimeout(r, 50));
const SIDES = { top: { from: [0.1, 1, 0.35], shift: [0, 0.2, 0] }, side: { from: [0.15, 0.1, 1], shift: [0.08, 0, 0] }, bottom: { from: [0.1, -0.35, 1], shift: [0, -0.3, 0] } };
// The sprout is thin and sways, so a click on its side has to aim at the stem.
const aims = (side: string) => side === "bottom" ? [-0.3, -0.38, -0.2].flatMap(y => Array.from({ length: 25 }, (_, i) => [(i + 1 >> 1) * (i % 2 ? 0.04 : -0.04), y, 0])) : side === "side" ? [[0.08, 0, 0], [0, 0, 0], [0, 0.1, 0], [0.1, 0.25, 0], [0, 0.35, 0], [-0.1, 0.25, 0], [0.05, -0.2, 0], [-0.05, -0.2, 0]] : [SIDES[side as "top"].shift];
const out: Record<string, unknown> = {}, copyOf: Record<string, string> = { "crate-a": "crate#1" };
for (const [object, copies] of Object.entries({ rock: ["rock-a", "rock-b"], lantern: ["lantern"], crate: ["crate-a", "crate-b", "crate-c"], mushroom: ["mushroom-a", "mushroom-b"], sprout: ["sprout"] })) {
  for (const name of copies) for (const [side, ray] of Object.entries(SIDES)) {
    let p: any;
    // From below first, then level, for objects that stand in the ground.
    for (const from of side === "bottom" ? [ray.from, [0.1, 0.12, 1]] : [ray.from]) for (const shift of p?.key?.endsWith(`/${object}.glb`) ? [] : aims(side)) { p = await s.do("probe", { object: name, from, shift }); if (p.key?.endsWith(`/${object}.glb`)) { p.ray = { object: name, from, shift }; break; } }
    if (p.error || !p.key.endsWith(`/${object}.glb`)) { console.log(`${name} ${side}: ${p.error ?? p.copy}`); continue; }
    // A crate that carries another one can't be clicked from above: that click is on the other crate.
    copyOf[name] ??= p.copy;
    if (p.copy === copyOf[name] || side !== "top") out[`${name}/${side}`] = p;
  }
}
writeFileSync(join(repo, "cli/live-edit/notes/places.json"), JSON.stringify(out, null, 1) + "\n");
await s.do("exit");
for (const [k, v] of Object.entries(out) as [string, any][]) console.log(k, v.copy, v.clicked.part, v.clicked.facing, v.clicked.height, JSON.stringify(v.place.up));
process.exit(0);
