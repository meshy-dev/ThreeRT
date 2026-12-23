// Sends the test notes to one or more setups, several times each, and keeps every answer in out/bench/<setup>.jsonl.
// A run that was stopped goes on where it was. Judging comes later (report.ts), so a better measure needs no new calls.
//   node cli/live-edit/bench/run.ts base,haiku --runs 5 --jobs 8 [--notes unseen] [--only t01,t02]
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Claude, LimitError } from "../../src/edit-claude.ts";
import { DEFAULT, noteWriter, setupOf, type Style } from "../../src/edit-llm.ts";
import type { Step } from "../../src/edit-plan.ts";
import type { Answer } from "../../src/edit-play.ts";
import { askAgent } from "./agent.ts";
import { caseOf, OUT, readNotes, type Note } from "./cases.ts";
import { pictureOf } from "./pictures.ts";
import { SETUPS } from "./setups.ts";

export interface Trial { note: string; run: number; at: string; /** Milliseconds until the operations were known; ms is until the whole answer was. */ early?: number; plan?: Answer["plan"]; /** What an agent left behind: its changes to one copy can't be written as a plan. */ steps?: Step[]; error?: string; refused?: string; ms: number; first?: number; describe?: number; input?: number; output?: number; thinking?: number; load?: string }

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { runs: { type: "string", default: "5" }, jobs: { type: "string", default: "8" }, notes: { type: "string", default: "tuning" }, only: { type: "string" }, tag: { type: "string", default: "" } } });
const names = (positionals[0] ?? "base").split(","), notes = readNotes(o.notes).filter(n => !o.only || o.only.split(",").includes(n.id));
mkdirSync(OUT, { recursive: true });
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

const lanes = names.map(name => {
  const setup = SETUPS[name];
  if (!setup) throw new Error(`There is no setup ${name}. Known: ${Object.keys(SETUPS).join(", ")}`);
  const style: Style = { ...DEFAULT, ...setup }, model = setup.agent ? undefined : new Claude(setupOf(style), Math.max(1, Math.ceil(Number(o.jobs) / names.length)) * (setup.race ?? 1));
  const file = join(OUT, `${o.notes === "tuning" ? "" : o.notes + "-"}${name}${o.tag}.jsonl`);
  const done = new Set(existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(l => { const t = JSON.parse(l) as Trial; return t.note + "/" + t.run; }) : []);
  return { name, setup, model, writer: model && noteWriter({ style, use: model }), file, done };
});
// All setups take turns, so that a slow quarter of an hour is slow for all of them.
const jobs: { lane: (typeof lanes)[number]; note: Note; run: number }[] = [];
for (let run = 1; run <= Number(o.runs); run++) for (const note of notes) for (const lane of lanes) if (!lane.done.has(note.id + "/" + run)) jobs.push({ lane, note, run });
const total = jobs.length;
let finished = 0, window = 0, resume = 0;

async function one({ lane, note, run }: (typeof jobs)[number]) {
  const c = caseOf(note), { setup, writer, model } = lane;
  for (;;) {
    if (Date.now() < resume) await wait(resume - Date.now());
    const trial: Trial = { note: note.id, run, at: new Date().toISOString(), ms: 0 };
    const picture = setup.picture ? pictureOf(note) : undefined;
    let from = performance.now();
    try {
      if (setup.agent) Object.assign(trial, await askAgent(c, setup.agent, { ...DEFAULT, ...setup }));
      else {
        await model!.rested(2500, setup.race);
        from = performance.now();
        const a = await writer!.plan({ store: c.store, key: c.key, note: note.note, place: c.place, clicked: c.clicked, picture }, undefined, () => { trial.early = Math.round(performance.now() - from); }), r = a.reply;
        window = r?.window ?? window;
        Object.assign(trial, { plan: a.plan, refused: a.refused, first: Math.round(a.ms.first), describe: Math.round(a.ms.describe), input: r?.inputTokens, output: r?.outputTokens, thinking: r?.thinkingTokens });
      }
    } catch (e) {
      if (e instanceof LimitError) {
        resume = Math.max(resume, e.resetsAt ? e.resetsAt * 1000 + 30000 : Date.now() + 5 * 60000);
        console.log(`Usage limit. Going on at ${new Date(resume).toISOString()}.`);
        continue;
      }
      trial.error = (e as Error).message;
    }
    trial.ms ||= Math.round(performance.now() - from);
    appendFileSync(lane.file, JSON.stringify(trial) + "\n");
    if (++finished % 40 === 0 || finished === total) console.log(`${new Date().toISOString().slice(11, 19)}  ${finished}/${total}  window ${Math.round(window * 100)} %`);
    return;
  }
}
await Promise.all(Array.from({ length: Number(o.jobs) }, async (_, i) => { await wait(i * 300); for (let j; (j = jobs.shift());) await one(j); }));
for (const l of lanes) l.model?.close();
process.exit(0);
