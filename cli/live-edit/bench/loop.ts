// The whole loop in the running game with the real model: click, note, edit on screen, sliders, undo. Every stage is on
// one clock. This is where the speed targets are measured.
//   node cli/live-edit/bench/loop.ts [--setup haiku] [--notes tuning] [--only t01,t02] [--runs 1] [--part 1/3] [--window]
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildLive } from "../../src/edit-build.ts";
import { Claude } from "../../src/edit-claude.ts";
import { DEFAULT, noteWriter, setupOf, type Style } from "../../src/edit-llm.ts";
import { evaluate, type Slider } from "../../src/edit-plan.ts";
import { OPERATIONS, type NumberParam } from "../../src/edit-ops.ts";
import { Session, type Timing } from "../../src/edit-play.ts";
import { waitGpuLock } from "../../../tools/lib/bench.ts";
import { quietGpu } from "../../../tools/lib/live.ts";
import { caseOf, compare, GIVEN, OUT, pickOf, readNotes, SAMPLE } from "./cases.ts";
import { SETUPS } from "./setups.ts";

const { values: o } = parseArgs({ options: { setup: { type: "string", default: "base" }, notes: { type: "string", default: "tuning" }, only: { type: "string" }, runs: { type: "string", default: "1" }, part: { type: "string", default: "1/1" }, window: { type: "boolean" }, tag: { type: "string", default: "" } } });
// No other measurement of this repository runs at the same time. What else the machine does is written down.
if (o.part === "1/1") await waitGpuLock("live edit loop");
const busy = await quietGpu();
const repo = resolve(import.meta.dirname, "../../.."), dir = mkdtempSync(join(tmpdir(), "loop-")), project = join(dir, "yard");
cpSync(SAMPLE, project, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
const [part, parts] = o.part.split("/").map(Number), all = readNotes(o.notes).filter(n => !o.only || o.only.split(",").includes(n.id));
const notes = Array.from({ length: Number(o.runs) }, () => all).flat().filter((_, i) => i % parts === part - 1);
const style: Style = { ...DEFAULT, ...SETUPS[o.setup] }, model = new Claude(setupOf(style), 2 * style.race);
const s = new Session(await buildLive({ project, out: join(dir, "out"), binary: process.env.THREERT_HYBRID_HOST ?? join(repo, "out/host/threert-hybrid") }), noteWriter({ style, use: model }));
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
process.on("exit", () => { s.stop(); rmSync(dir, { recursive: true, force: true }); });

await s.start(o.window ? ["--window"] : ["--frames", "100000000", "--timeout", "3000"], { test: { seed: 1 } });
for (;;) { const st = await s.do("stats"); if (st?.active && !st.rasterReason && !st.pendingPrograms) break; await wait(50); }
await wait(1000);
await s.do("pause");
const file = join(OUT, `loop-${o.notes === "tuning" ? "" : o.notes + "-"}${o.setup}${o.tag}.jsonl`);
mkdirSync(OUT, { recursive: true });
const loads: number[] = [], drags: number[] = [], done: (Partial<Timing> & { ok: boolean; /** No answer, or none that could be used: how long that took. */ failed?: number })[] = [];
for (const n of notes) {
  const c = caseOf(n), { ray } = pickOf(n);
  await s.do("probe", { ...ray, select: true });
  if (n.given) { s.store.apply(c.key, GIVEN[n.given], { ...c.place, on: undefined }, "cli"); await s.next("shown"); await s.do("probe", { ...ray, select: true }); }
  const version = s.store.get(c.key).version, before = s.store.get(c.key).steps, copy = c.clicked.copy;
  // A person needs a few seconds to type a note. The model's process gets the same time to start.
  await model.rested(2500, style.race);
  const timing = new Promise<Timing>(r => s.once("timing", r)), noted = new Promise<any>(r => s.once("noted", r)), sent = performance.now();
  await s.do("note", { text: n.note });
  const m = await noted, ms = performance.now() - sent, t = m.error || !m.done.changed ? undefined : await timing;
  const { model: source } = s.store.source(c.key), after = s.store.get(c.key);
  const v = m.error ? { ok: false, text: m.error } : compare(c, evaluate(source, before, copy).model, evaluate(source, after.steps, copy).model, m.answer.plan.cannot);
  const row = { note: n.id, at: new Date().toISOString(), right: v.ok, text: v.ok ? undefined : v.text, answered: Math.round(ms), ...t, tokens: m.answer?.reply?.outputTokens, load: Math.round(loadavg()[0]) };
  loads.push(row.load);
  done.push({ ...t, ok: v.ok, failed: m.error ? ms : undefined });
  // Drag the first slider through its range the way a hand does it: a new value every frame or two.
  let mine: number[] = [];
  if (after.sliders[0] && t) {
    const { step, param } = after.sliders[0] as Slider, p = OPERATIONS[after.steps.find(x => x.id === step)!.op].params[param] as NumberParam, was = (await s.do<number[]>("slides")).length;
    for (let i = 0; i < 16; i++) { await s.do("slide", { step, param, value: p.min + (p.max - p.min) * (0.2 + 0.04 * i), done: i === 15 }); await wait(30); }
    await wait(400);
    mine = (await s.do<number[]>("slides")).slice(was);
    drags.push(...mine);
  }
  appendFileSync(file, JSON.stringify({ ...row, drags: mine.map(Math.round) }) + "\n");
  console.log(`${n.id} ${v.ok ? "right" : "WRONG"}  ${t ? `on screen ${(t.frame / 1000).toFixed(2)} s` : `answered ${(ms / 1000).toFixed(2)} s`}  “${n.note}”${v.ok ? "" : "  " + v.text.slice(0, 200)}`);
  while (s.store.get(c.key).version && s.store.get(c.key).version >= version && (s.store.get(c.key).steps.length || !version)) { const shown = s.next("shown").catch(() => {}); await s.do("undo"); await shown; if (!s.store.get(c.key).undo) break; }
}
const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))] ?? NaN, line = (name: string, v: number[]) => console.log(`${name.padEnd(34)} median ${at(v, 0.5).toFixed(0).padStart(6)}   90 % ${at(v, 0.9).toFixed(0).padStart(6)}   worst ${at(v, 1).toFixed(0).padStart(6)}   n ${v.length}`);
const timed = done.filter(t => t.frame !== undefined) as Timing[];
console.log(`\n${done.filter(d => d.ok).length} of ${done.length} right, ${o.window ? "in a window" : "without a window"}. ${loads.length ? `${Math.min(...loads)} to ${Math.max(...loads)}` : "no"} other processes were waiting for ${cpus().length} cores${busy.length ? "; " + busy.join(", ") : ""}. Milliseconds:`);
line("note sent to description ready", timed.map(t => t.described));
line("description to the operations", timed.map(t => t.reply - t.described));
line("  the sliders after that", timed.map(t => t.answered - t.reply));
line("answer to edit applied in the game", timed.map(t => t.applied - t.reply));
line("  of which building the mesh", timed.map(t => t.build));
line("applied to on screen", timed.map(t => t.frame - t.applied));
const failed = done.flatMap(d => d.failed ?? []), idle = done.length - timed.length - failed.length;
line("NOTE TO VISIBLE EDIT", [...timed.map(t => t.frame), ...failed]);
console.log(`  (with ${failed.length} failed notes, each counted with the time until its error; ${idle} notes rightly or wrongly changed nothing and are not in it)`);
line("note to GLB saved", timed.map(t => t.saved));
line("SLIDER TO VISIBLE CHANGE", drags);
model.close();
await s.do("exit").catch(() => {});
process.exit(0);
