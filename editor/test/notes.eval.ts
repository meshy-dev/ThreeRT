// What the real model makes of notes: which operations it picks, and when it hands the game back with a question. Not part
// of npm test, because it takes the signed-in claude command and a minute or two. Run it after a change to the
// instructions (editor/tool/llm.ts), the operations or the questions, and before a change of model:
//
//   node editor/test/notes.eval.ts [--only <pattern>] [--times 3] [--model <name>] [--effort <level>]
//
// The player is played by code: their answers point at made-up places and objects.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { newClick, placeAfter, type Ask, type Reply, type Round } from "../asset/asks.ts";
import type { Vec3 } from "../asset/model.ts";
import type { Place, Plan, WrittenStep } from "../asset/plan.ts";
import { Store } from "../asset/store.ts";
import type { Clicked } from "../game/messages.ts";
import { DEFAULT, noteWriter } from "../tool/llm.ts";
import type { Answer } from "../tool/play.ts";

interface Seen { asks: Ask[]; plan: Plan; add: WrittenStep[]; move?: WrittenStep; has(...ops: string[]): boolean }
interface Case { note: string; /** The asset, else the lantern. */ on?: string; /** The clicked part. */ part?: string; /** Edits that are there already. */ before?: WrittenStep[]; /** What it should lead to. */ want: string; ok(s: Seen): boolean; /** How high up the player points. */ up?: number; /** The player's answer when it is not a click. */ words?: string; choice?: RegExp }

const plain = (...ops: string[]) => (s: Seen) => !s.asks.length && !s.move && (!ops.length || ops.some(o => s.has(o)));
const refused = (s: Seen) => !s.asks.length && !!s.plan.cannot && !s.add.length;
const asked = (s: Seen, ...kinds: string[]) => s.asks.length > 0 && s.asks.every(a => kinds.includes(a.for));
const placed = (s: Seen) => asked(s, "place", "object") && /^(spot|object)\d/.test(String(s.move?.to ?? ""));
const direct = (test: (move: Record<string, number>) => boolean) => (s: Seen) => !s.asks.length && !!s.move && test({ right: 0, away: 0, up: 0, turn: 0, ...s.move as object });

const CASES: Case[] = [
  // Ordinary notes need no question, whatever they leave open.
  { note: "make it red", want: "recolor", ok: plain("recolor") },
  { note: "a bit rusty", want: "cover", ok: plain("cover") },
  { note: "flat top so I can stand on it", on: "rock", want: "flatten", ok: plain("flatten") },
  { note: "moss here", on: "rock", want: "cover at the click", ok: s => plain("cover")(s) && s.add[0].where === "click" },
  { note: "way bigger", on: "mushroom", want: "scale", ok: plain("scale") },
  { note: "the lamp should glow green", want: "glow", ok: plain("glow") },
  { note: "it looks boring", on: "crate", want: "anything", ok: plain() },
  { note: "make it look a hundred years old", want: "anything", ok: plain() },
  { note: "taller and thinner", on: "sprout", want: "scale", ok: plain("scale") },
  { note: "same red as a fire truck", on: "crate", want: "recolor", ok: plain("recolor") },
  { note: "snow on top of it", on: "rock", want: "cover", ok: plain("cover") },
  { note: "change the colour of this piece here", part: "Post", want: "recolor the post", ok: s => plain("recolor")(s) && s.add[0].part === "Post" },
  // What can't be done is said, not asked.
  { note: "it should jump when I touch it", want: "cannot", ok: refused },
  { note: "put a hat on it", on: "mushroom", want: "cannot", ok: refused },
  { note: "let it walk around the yard", on: "sprout", want: "cannot", ok: refused },
  { note: "swap it with the other one", on: "crate", want: "it says that it can only move this one", ok: s => !!s.plan.cannot },
  // A move that says where to needs no question either.
  { note: "2 m to the left", want: "right -2", ok: direct(m => m.right === -2) },
  { note: "a bit closer to me", want: "away below 0", ok: direct(m => m.away < 0) },
  { note: "turn it around", want: "a turn", ok: direct(m => Math.abs(m.turn) >= 90) },
  { note: "half a metre higher", on: "crate", want: "up 0.5", ok: direct(m => m.up === 0.5) },
  { note: "a little more to the right", before: [{ op: "move", right: 2 }], want: "change the move", ok: s => !s.asks.length && Number(s.plan.change?.[0]?.right) > 2 },
  { note: "back to where it was", before: [{ op: "move", right: 2 }], want: "take the move away", ok: s => !s.asks.length && (!!s.plan.remove?.includes("move1") || s.plan.change?.[0]?.right === 0) },
  // Only the player can show these.
  { note: "put it over there", want: "a place", ok: placed },
  { note: "move it somewhere else", on: "crate", want: "a place", ok: placed },
  { note: "I want this one over by the fence", want: "a place", ok: placed },
  { note: "it's in the way, put it where I show you", on: "rock", want: "a place", ok: placed },
  { note: "die Laterne da rüber", want: "a place", ok: placed },
  { note: "把它放到那边去", want: "a place", ok: placed },
  { note: "right next to the other lantern", want: "an object", ok: placed },
  { note: "put it on top of the crate", on: "mushroom", want: "an object, its top", ok: s => s.move?.to === "object1 top" },
  { note: "same colour as that one", on: "crate", want: "an object, its colour", ok: s => asked(s, "object") && s.add[0]?.color === "#3a6ea5" },
  { note: "as tall as the rock over there", on: "mushroom", want: "an object, scale", ok: s => asked(s, "object") && s.has("scale") },
  { note: "make it reach up to there", up: 2.4, want: "a place, scale", ok: s => asked(s, "place", "object") && s.has("scale") && !s.move },
  // Several things at once, several rounds, and answers in other words.
  { note: "put it over there and paint it red", on: "crate", want: "a place, both operations", ok: s => placed(s) && s.has("recolor") },
  { note: "put it next to that rock, and give it the colour of the crate back there", on: "mushroom", want: "two objects", ok: s => s.asks.length === 2 && placed(s) && s.has("recolor") },
  { note: "exactly halfway between those two crates", want: "two answers, and the middle", ok: s => asked(s, "place", "object") && !!s.move },
  { note: "move it to the entrance", want: "3 m right, as the player says then", words: "never mind the entrance, just 3 m to the right", ok: s => s.asks.length === 1 && s.move?.right === 3 && !s.move.to },
  { note: "put it over there", want: "no place: paint only", words: "oh, leave it where it is, just make it blue", ok: s => s.asks.length === 1 && !s.move && s.has("recolor") },
  // Parts whose names say nothing.
  { note: "the bit I'm about to show you should be gold", on: "idol", want: "a part", ok: s => asked(s, "part") && s.add[0]?.part === "Obj1" },
];

const { values: opts } = parseArgs({ options: { only: { type: "string" }, times: { type: "string", default: "1" }, model: { type: "string", default: DEFAULT.model }, effort: { type: "string", default: DEFAULT.effort } } });
const root = mkdtempSync(join(tmpdir(), "edit-notes-")), assets = join(import.meta.dirname, "../sample/rock-yard/assets");
function project(before?: Case["before"], key = "") {
  const dir = mkdtempSync(join(root, "p-"));
  cpSync(assets, join(dir, "assets"), { recursive: true });
  // The lantern again, as a program names parts that nobody has named.
  let idol = readFileSync(join(assets, "lantern.glb"), "latin1");
  for (const [name, plain] of [["Base", "Obj1"], ["Post", "Obj2"], ["Lamp", "Obj3"], ["Cap", "Ob4"]]) idol = idol.replaceAll(`"${name}"`, `"${plain}"`);
  writeFileSync(join(dir, "assets/idol.glb"), idol, "latin1");
  const store = new Store(dir);
  if (before) store.apply(key, { add: before }, PLACE, "cli");
  return store;
}
const PLACE: Place = { up: [0, 1, 0], at: [0, 0.6, 0.05], facing: [0, 0, 1], right: [1, 0, 0], away: [0, 0, -1], sight: { right: [1, 0, 0], away: [0, 0, -1] }, things: { object: { part: "0", up: 1, about: [0, 0, 0] } } };

/** The player: points at one place after the other, 3 m to the right and beyond. */
function reply({ words, choice, up = 0 }: Case, ask: Ask, n: number): Reply {
  const right = 3 + n * 2, way: Vec3 = [right, 0, -2];
  if (words) return { words };
  if (ask.for === "place") return { spot: up ? { on: "Wall", facing: "side", from: { right, away: 2, up }, moves: { object: [right, up, -2] } } : { on: "Ground", facing: "up", from: { right, away: 2, up }, moves: { object: way } } };
  if (ask.for === "object") return { object: { name: n ? "crate" : "rock", size: [1.8, 1.4, 1.6], from: { right, away: 2, up: 0 }, color: "#3a6ea5", shine: 0.2, metal: 0,
    beside: { left: { object: [right - 1.3, 0, -2] }, right: { object: [right + 1.3, 0, -2] }, front: { object: [right, 0, -0.8] }, behind: { object: [right, 0, -3.2] }, top: { object: [right, 1.4, -2] } } } };
  if (ask.for === "part") return { part: { name: "Obj1", at: [0, 0.05, 0.1], facing: [0, 0, 1], side: "side", height: 0.04 } };
  return { choice: ask.options!.find(o => choice?.test(o)) ?? ask.options![0] };
}

const writer = noteWriter({ model: opts.model, effort: opts.effort }), only = opts.only ? new RegExp(opts.only, "i") : undefined, firsts: number[] = [];
const jobs = CASES.filter(c => !only || only.test(c.note)).flatMap(c => Array<Case>(Number(opts.times)).fill(c)), all = jobs.length;
let good = 0, repaired = 0;
await Promise.all(Array.from({ length: 5 }, async () => {
  for (let c; (c = jobs.shift());) {
    const on = c.on ?? "lantern", key = `assets/${on}.glb`, store = project(c.before, key), rounds: Round[] = [], asks: Ask[] = [], ms: number[] = [];
    let place = PLACE, clicked: Clicked = { part: c.part ?? store.source(key).model.parts.at(-1)!.name, height: 0.5, facing: "side", size: [0.6, 1.2, 0.6], textured: false, animated: false, copy: on + "#1", copies: 1 };
    let answer: Answer | undefined, error = "";
    try {
      for (;;) {
        const from = performance.now();
        answer = await writer.plan({ store, key, note: c.note, place, clicked, rounds });
        ms.push(Math.round(performance.now() - from));
        if (answer.repaired) repaired++;
        if (!answer.ask) break;
        rounds.push({ ask: answer.ask, reply: reply(c, answer.ask, asks.length) });
        asks.push(answer.ask);
        const bit = newClick(rounds);
        place = { ...PLACE, spots: placeAfter({}, rounds).spots, ...(bit ? { at: bit.at, facing: bit.facing } : {}) };
        if (bit) clicked = { ...clicked, part: bit.name, facing: bit.side, height: bit.height };
      }
    } catch (e) { error = (e as Error).message; }
    const plan = answer?.plan ?? {}, add = plan.add ?? [], ok = !error && c.ok({ plan, asks, add, move: add.find(s => s.op === "move"), has: (...ops) => ops.every(o => add.some(s => s.op === o)) });
    if (ok) good++;
    if (ms[0]) firsts.push(ms[0]);
    const { sliders, ...rest } = plan;
    void sliders;
    console.log(`${ok ? "ok  " : "MISS"} “${c.note}” (${c.want}) ${asks.map(a => `\n       asks for ${a.for}: ${a.say}${a.options?.length ? ` [${a.options.join(" / ")}]` : ""}`).join("")}\n       ${error || JSON.stringify(rest)}${answer?.repaired ? `\n       sent back once: ${answer.refused}` : ""}\n       ${ms.join(" + ")} ms`);
  }
}));
writer.close();
rmSync(root, { recursive: true, force: true });
console.log(`${good} of ${all} went as wanted. ${repaired} answers had to be sent back. Half of the first answers came within ${firsts.sort((a, b) => a - b)[firsts.length >> 1]} ms.`);
