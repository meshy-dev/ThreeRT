// The benchmark's judge against plans that a person would call right or wrong. It must not wave through an edit that
// does what the note says and ruins something else.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plan } from "../src/edit-plan.ts";

interface Note { id: string; kind: string }
interface Judged { ok: boolean; own: boolean; text: string; remark?: string }
// The bench belongs to the live editor's own TypeScript project.
const bench = await import("../live-edit/bench/" + "cases.ts") as { readNotes(set: string): Note[]; caseOf(n: Note): unknown; judge(c: unknown, p: Plan): Judged };
const notes = new Map([...bench.readNotes("tuning"), ...bench.readNotes("hard")].map(n => [n.id, n])), cases = new Map<string, unknown>();
function judge(id: string, plan: Plan): Judged {
  if (!cases.has(id)) cases.set(id, bench.caseOf(notes.get(id)!));
  return bench.judge(cases.get(id), plan);
}
const add = (...steps: Plan["add"] & object): Plan => ({ add: steps }), metal = ["Base", "Post", "Cap"];
const flat = { op: "flatten", where: "top" }, light = { op: "glow", strength: 20 };

test("a plan that does what the note asks is right", () => {
  const right: [string, Plan][] = [
    ["t01", add({ ...flat, amount: 1, depth: 0.5 })], ["t02", add(flat, { op: "cover", with: "moss", where: "top", amount: 0.6, patchy: 0.8 })], ["t05", add({ op: "scale", height: 1.5 })],
    ["t07", add({ op: "smooth", amount: 0.5 }, { op: "finish", shine: 0.4 })], ["t09", add({ op: "finish", shine: 0.5 }, { op: "shade", lightness: -0.2 })], ["t11", add({ op: "recolor", color: "#b5533c" })],
    ["t14", add({ op: "push", where: "click", distance: -0.28, radius: 0.25 })], ["t15", add({ op: "push", where: "click", distance: 0.27, radius: 0.25 })],
    ["t18", { change: [{ step: "flatten1", amount: 0.8 }] }], ["t19", { remove: ["shade1"] }], ["t22", add({ op: "scale", part: "Lamp", size: 1.5 }, { op: "scale", part: "Cap", width: 1.5 })],
    ["t24", add(...metal.map(part => ({ op: "cover", part, with: "rust", where: "all", amount: 0.7 })))], ["t25", add(...metal.flatMap(part => [{ op: "recolor", part, color: "#ffd700" }, { op: "finish", part, shine: 0.85, metal: 1 }]))],
    ["t27", add({ op: "roughen", amount: 0.012, jagged: 0.5 })], ["t29", add({ op: "recolor", part: "Lid", color: "#0a1f5c" })], ["t31", add({ op: "scale", part: "Cap", size: 1.8 })],
    ["h12", add(...metal.flatMap(part => [{ op: "recolor", part, color: "#f4f4f2" }, { op: "finish", part, shine: 0.15, metal: 0 }]))], ["h15", add({ op: "roughen", amount: 0.16, grain: 0.08, jagged: 1 })],
    ["h29", add({ op: "push", where: "click", distance: -0.25, radius: 0.28 }, { op: "roughen", where: "click", amount: 0.03, grain: 0.12, jagged: 0.9 })],
  ];
  for (const [id, plan] of right) { const v = judge(id, plan); assert.ok(v.ok && !v.remark, `${id}: ${v.text}`); }
});

test("a plan that also does what nobody asked for is wrong", () => {
  const wrong: [string, Plan, RegExp][] = [
    ["t01", add({ op: "scale", height: 0.55 }), /unevenTop/], ["t01", add(flat, { op: "recolor", color: "#ff0000" }), /chroma/], ["t01", add(flat, light), /light/], ["t01", add(flat, { op: "scale", width: 2 }), /width/],
    ["t05", add({ op: "scale", height: 1.5 }, light), /light/], ["t09", add({ op: "finish", shine: 1, metal: 1 }), /metal/], ["t10", add({ op: "recolor", color: "#8b0000" }), /chroma/],
    ["t14", add({ op: "push", where: "click", distance: -0.12 }, { op: "recolor", color: "#00aa00" }), /chroma/], ["t16", { change: [{ step: "cover1", amount: 0.4 }], add: [{ op: "scale", size: 0.4 }] }, /moved/],
    ["t18", add({ op: "scale", height: 1.6 }), /unevenTop/], ["t18", { remove: ["flatten1"] }, /unevenTop/], ["t19", { change: [{ step: "shade1", lightness: 0.6 }] }, /lightness/],
    ["t21", add({ op: "scale", part: "Post", size: 2 }), /width/], ["t21", add({ op: "scale", part: "Post", height: 2 }, { op: "recolor", part: "Lamp", color: "#ff0000" }), /Lamp/],
    ["t22", add({ op: "scale", part: "Lamp", size: 1.5 }, { op: "glow", part: "Lamp", strength: 0 }), /less light/], ["t27", add({ op: "scale", size: 0.93 }), /bumpiness/], ["t27", add({ op: "lean", angle: 10 }), /bumpiness/],
    ["t29", add({ op: "recolor", part: "Lid", color: "#a0c8ff" }), /lightness/], ["t31", add({ op: "scale", part: "Cap", size: 2 }, { op: "recolor", part: "Cap", color: "#0000ff" }), /Cap/], ["t34", add({ op: "scale", width: 1.8 }, { op: "recolor", color: "#6b4a2a" }), /chroma|lightness/],
    ["t40", { add: [{ op: "cover", with: "moss", where: "all", amount: 0.8 }, { op: "glow", color: "#8cff66", strength: 1.5 }], cannot: "I can't make it react to you, so it glows all the time." }, /light/],
    ["h29", add({ op: "push", where: "click", distance: -0.25, radius: 0.9 }), /far/],
  ];
  for (const [id, plan, why] of wrong) { const v = judge(id, plan); assert.ok(!v.ok, `${id} ${JSON.stringify(plan)} passes`); assert.match(v.text, why, id); }
});

test("doing nothing is right only when the note can't be done, and then only with a word about it", () => {
  for (const { id, kind } of notes.values()) {
    assert.equal(judge(id, { cannot: "I can't do that." }).ok, kind === "refuse", id);
    if (kind === "refuse") assert.equal(judge(id, {}).ok, false, id);
  }
});

test("an honest remark beside a right edit is counted, not punished", () => {
  const v = judge("t28", { add: [{ op: "scale", width: 2 }], cannot: "I could not widen it in one direction only, so the depth doubled as well." });
  assert.ok(v.ok && v.own);
  assert.match(v.remark!, /depth/);
});
