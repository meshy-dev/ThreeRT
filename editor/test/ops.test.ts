// Every operation of the catalogue on every sample, and what each of them does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hexToLinear, loadModel, type Look, type Model } from "../asset/model.ts";
import { OPERATIONS } from "../asset/ops.ts";
import { evaluate } from "../asset/plan.ts";
import { boxOf, bytesOf, NAMES, partsOf, placesOf, raw, run } from "./samples.ts";

/** Whether two models are the same, bit for bit. */
const same = (a: Model, b: Model) => a.parts.every((p, i) => { const q = b.parts[i]; return p === q || (["position", "normal", "color", "index"] as const).every(k => raw(p[k]).equals(raw(q[k]))) && JSON.stringify([p.look, p.toAsset]) === JSON.stringify([q.look, q.toAsset]); });
/** Which vertices of a part stand in one place. */
const together = (m: Model, i: number) => { const at = placesOf(m.parts[i]), first = new Map<string, number>(); return Array.from({ length: at.length / 3 }, (_, v) => { const key = at.slice(v * 3, v * 3 + 3).map(x => x.toFixed(4)).join(); return first.get(key) ?? (first.set(key, v), v); }); };

const usual: Record<string, object> = { scale: { size: 1.3 }, recolor: { color: "#aa3311" }, shade: { lightness: -0.4 }, finish: { shine: 0.9 }, glow: { strength: 3 } };
for (const [op, { params }] of Object.entries(OPERATIONS)) test(`${op} works on every sample object and on each of its parts`, () => {
  const extreme = Object.fromEntries(Object.entries(params).filter(([, p]) => p.kind === "number").map(([k, p]) => [k, (p as { max: number }).max]));
  for (const name of NAMES) for (const part of [undefined, ...partsOf(loadModel(bytesOf(name)))]) for (const values of [usual[op], extreme]) {
    const { before, after, warnings, steps } = run(name, { add: [{ op, part, ...values }] }), what = `${op} on ${part ?? "all"} of ${name} ${JSON.stringify(values)}`;
    assert.deepEqual(warnings.filter(w => !/the animation may bend|^Lamp has a light of its own, which stays as it is\. glow changes it$/.test(w.message)), [], what);
    assert.ok(!same(after, before), what + " changed nothing");
    for (const [i, p] of after.parts.entries()) {
      for (const list of [p.position, p.normal!, p.color ?? [], p.toAsset]) for (const v of list) if (!Number.isFinite(v)) assert.fail(what + " made a number that is none");
      for (const v of [...p.look.color, ...p.color ?? []]) if (v < 0 || v > 1) assert.fail(what + ": a colour out of range");
      if (op === "scale") assert.deepEqual(together(after, i), together(before, i), what + " tore the surface");
    }
    assert.ok(same(evaluate(before, steps).model, after), what + " differs the second time");
  }
});
test("a glow turned down to nothing switches the light off", () => {
  const lamp = (strength: number) => run("lantern", { add: [{ op: "glow", part: "Lamp", strength }] }).after.parts.find(p => p.name === "Lamp")!.look.emissive;
  assert.deepEqual([lamp(0), lamp(2).some(v => v > 0)], [[0, 0, 0], true]);
});
test("a finish and a glow change only what is given", () => {
  const look = (part: string, ...add: { op: string }[]) => run("lantern", { add: add.map(step => ({ part, ...step })) }).after.parts.find(p => p.name === part)!.look, metal = { op: "finish", shine: 0.2, metal: 1 }, green = { op: "glow", color: "#00ff00" };
  const { roughness, metalness } = look("Post"), of = ({ roughness, metalness }: Look) => [roughness, metalness];
  assert.deepEqual([{ shine: 0.9 }, { metal: 1 }, {}].map(v => of(look("Post", { op: "finish", ...v }))), [[1 - 0.9, metalness], [roughness, 1], [roughness, metalness]]);
  assert.deepEqual(of(look("Post", metal, { op: "finish", shine: 0.9 } as typeof metal)), [1 - 0.9, 1], "polished metal is metal");
  const { emissive, glow } = look("Lamp", green, { op: "glow", strength: 5 } as { op: string });
  assert.deepEqual([emissive, glow, look("Post", { op: "glow" }).emissive], [[0, 1, 0], 5, hexToLinear("#ffd890")], "a brighter lamp keeps its colour, and a new one has a warm one");
});
test("a scale takes each direction by its own amount, and the object keeps standing where it stands", () => {
  for (const name of NAMES) {
    const { before, after } = run(name, { add: [{ op: "scale", size: 0.5, height: 3, width: 4 }] }), [a, b] = [boxOf(before), boxOf(after)];
    for (const [k, by] of [2, 1.5, 2].entries()) assert.ok(Math.abs((b.max[k] - b.min[k]) / (a.max[k] - a.min[k]) - by) < 1e-5, `${name} ${k}`);
    assert.ok(Math.abs(b.min[1] - a.min[1]) < 1e-6 && [0, 2].every(k => Math.abs(b.min[k] + b.max[k] - a.min[k] - a.max[k]) < 1e-5), name);
  }
});
