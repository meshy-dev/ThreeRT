// Judges the kept answers and prints one line per setup. "Side effects" are answers that do what the note asks and
// change something else as well; they count as wrong. "Remarks" are right, but say that something could not be done.
//   node cli/live-edit/bench/report.ts [base,haiku | all] [--notes unseen] [--fails] [--save results.json]
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { OUT, readNotes } from "./cases.ts";
import type { Trial } from "./run.ts";

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { notes: { type: "string", default: "tuning" }, fails: { type: "boolean" }, each: { type: "boolean" }, fresh: { type: "boolean" }, since: { type: "string" } } });
const notes = new Map(readNotes(o.notes).map(n => [n.id, n])), prefix = o.notes === "tuning" ? "" : o.notes + "-";
const all = readdirSync(OUT).filter(f => f.endsWith(".jsonl") && (prefix ? f.startsWith(prefix) : !/^(unseen|hard|loop)-/.test(f))).map(f => f.slice(prefix.length, -6));
const names = !positionals[0] || positionals[0] === "all" ? all : positionals[0].split(",");
const cacheFile = join(OUT, "judged.json"), source = ["measure.ts", "cases.ts", "../../src/edit-ops.ts", "../../src/edit-plan.ts", "../../src/edit-model.ts", "../notes/places.json"].map(f => readFileSync(join(import.meta.dirname, f), "utf8")).join("");
const stamp = createHash("sha256").update(source).digest("hex").slice(0, 12), kept = existsSync(cacheFile) && !o.fresh ? JSON.parse(readFileSync(cacheFile, "utf8")) : {};
const cache: Record<string, { ok: boolean; own: boolean; text: string; remark?: string }> = kept.stamp === stamp ? kept.verdicts : {};
const keyOf = (t: Trial) => createHash("sha256").update(JSON.stringify([t.note, notes.get(t.note)!.check, t.plan, t.steps])).digest("hex").slice(0, 20);

const sets = names.map(name => ({ name, trials: readFileSync(join(OUT, prefix + name + ".jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l) as Trial).filter(t => notes.has(t.note)) }));
const todo = new Map<string, Trial>();
for (const { trials } of sets) for (const t of trials) if (t.plan && !cache[keyOf(t)]) todo.set(keyOf(t), t);
const list = [...todo];
if (list.length) await Promise.all(Array.from({ length: Math.min(7, list.length) }, () => new Promise<void>((done, fail) => {
  const w = new Worker(new URL("./judge.ts", import.meta.url));
  const next = () => { const j = list.shift(); if (j) w.postMessage({ id: j[0], note: j[1].note, plan: j[1].plan, steps: j[1].steps }); else { void w.terminate(); done(); } };
  w.on("message", m => { cache[m.id] = { ok: m.ok, own: m.own, text: m.text, remark: m.remark }; next(); }).on("error", fail);
  next();
})));
writeFileSync(cacheFile, JSON.stringify({ stamp, verdicts: cache }));

const verdict = (t: Trial): (typeof cache)[string] => t.plan ? cache[keyOf(t)] : { ok: false, own: false, text: t.error ?? "no plan" };
// An answer that was taken when it was given, but that today's rules send back, says nothing about its setup.
const outdated = (t: Trial) => !!t.plan && verdict(t).text.startsWith("the plan is refused");
const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))] ?? NaN, s = (ms: number) => (ms / 1000).toFixed(2);
/** When the edit could be seen: a call's operations are known, or an agent's first command has written something. */
const shown = (t: Trial) => t.early ?? (t.steps ? t.first : undefined) ?? t.ms;
/** Wilson's 95 % interval for a share. */
const interval = (k: number, n: number) => { const z = 1.96, p = k / n, d = 1 + z * z / n, m = p + z * z / (2 * n), r = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(m - r) / d, (m + r) / d].map(x => Math.round(x * 100)); };
console.log("setup               n   right  (95 %)   notes always right   edit s  90 %   worst   answer s  asked twice  errors  out tok  think  side effects  remarks  outdated");
for (const { name, trials: kept } of sets) {
  const trials = kept.filter(t => !outdated(t));
  const right = trials.filter(t => verdict(t).ok).length, ids = [...new Set(trials.map(t => t.note))], ms = trials.map(shown), mean = (f: (t: Trial) => number | undefined) => { const v = trials.map(f).filter(x => x !== undefined) as number[]; return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : 0; };
  console.log(`${name.padEnd(17)} ${String(trials.length).padStart(3)}   ${(right / trials.length * 100).toFixed(1).padStart(5)} %  ${interval(right, trials.length).join("–").padEnd(7)}  ${String(ids.filter(id => trials.filter(t => t.note === id).every(t => verdict(t).ok)).length).padStart(3)}/${ids.length}` +
    `              ${s(at(ms, 0.5)).padStart(5)}  ${s(at(ms, 0.9)).padStart(5)}  ${s(at(ms, 1)).padStart(6)}  ${s(at(trials.map(t => t.ms), 0.5)).padStart(8)}  ${String(trials.filter(t => t.refused).length).padStart(6)}  ${String(trials.filter(t => t.error).length).padStart(8)}  ${String(mean(t => t.output)).padStart(6)}  ${String(mean(t => t.thinking)).padStart(5)}` +
    `  ${String(trials.filter(t => verdict(t).own && !verdict(t).ok).length).padStart(12)}  ${String(trials.filter(t => verdict(t).remark).length).padStart(7)}  ${String(kept.length - trials.length).padStart(8)}`);
}
if (o.fails) for (const { name, trials } of sets) {
  console.log("\n" + name);
  for (const [id, n] of notes) {
    const mine = trials.filter(t => t.note === id && !outdated(t)), bad = mine.filter(t => !verdict(t).ok);
    if (!bad.length) continue;
    console.log(`  ${id} ${n.object} “${n.note}” wrong ${bad.length}/${mine.length}`);
    for (const t of bad.slice(0, 2)) console.log(`      ${verdict(t).text.slice(0, 260)}\n      ${JSON.stringify({ ...t.plan, sliders: undefined }).slice(0, 300)}`);
  }
}
