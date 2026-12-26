// Plans: what an edit asks for, checked as a whole before anything changes.
//
// A plan adds steps, changes the values of steps that are already there, or removes them. It applies completely or
// not at all. Every refusal names the step, the bad value, what is allowed, and a corrected step that passes.
import { isDeepStrictEqual } from "node:util";
import { Body, normalize, type Model, type Part, type Vec3 } from "./model.ts";
import { OPERATIONS, type Param, type Target, type Values, type Where, type Operation } from "./ops.ts";

/** One operation of an asset's list. */
export interface Step extends Target {
  id: string; op: string; values: Values; seed: number;
  /** Which way is up, in the asset's own space. */
  up: Vec3;
  /** The clicked spot and the direction it faces, for a step that is or was about one. */
  at?: Vec3; facing?: Vec3;
}

/** What new steps are told beside their plan: which way is up, and the spot that is meant, if one is. */
export interface Place { up?: Vec3; at?: Vec3; facing?: Vec3 }
/** A step as a person or an LLM writes it: the operation, its target and its values side by side. */
export type WrittenStep = { op: string } & Record<string, unknown>;
export interface Plan { add?: WrittenStep[]; change?: ({ step: string } & Record<string, unknown>)[]; remove?: string[] }

/** `example` is what belongs in the place of the bad value: a step, a change, or a whole plan when a field of the plan is wrong. */
export interface Problem { step: string; field?: string; value?: unknown; message: string; allowed?: string; example?: unknown }
export class PlanError extends Error {
  readonly problems: Problem[];
  constructor(problems: Problem[]) {
    super(problems.map(p => `${p.step}: ${p.message}${p.allowed ? ` Allowed: ${p.allowed}.` : ""}` +
      (p.example ? ` For example ${JSON.stringify(p.example)}.` : "")).join("\n"));
    this.problems = problems;
  }
}

const TARGET = ["part", "where", "above", "below"];
export const allowed = (p: Param) => p.kind === "number" ? `${p.min} to ${p.max} (${p.unit})`
  : p.kind === "choice" ? p.choices.join(", ") : "a colour such as #8a4b2f";
/** Whether an operation takes this value. */
const fits = (p: Param, value: unknown) => p.kind === "number" ? typeof value === "number" && value >= p.min && value <= p.max
  : typeof value === "string" && (p.kind === "choice" ? p.choices.includes(value) : /^#[0-9a-f]{6}$/i.test(value));

/** A step that passes: the written one with every bad field put right. */
function corrected(op: string, given: Record<string, unknown>, bad: Set<string>): WrittenStep {
  const out: WrittenStep = { op };
  const spec = OPERATIONS[op];
  for (const [key, value] of Object.entries(given)) {
    if (key === "op" || (!TARGET.includes(key) && !spec.params[key]) || (spec.whole && (key === "above" || key === "below"))) continue;
    if (!bad.has(key)) out[key] = value;
    else if (key === "where") out.where = spec.where[0];
    else if (spec.params[key]?.kind === "number" && typeof value === "number") {
      out[key] = Math.min(spec.params[key].max, Math.max(spec.params[key].min, value));
    } else if (spec.params[key]) out[key] = spec.params[key].default;
  }
  if (out.where === undefined && !spec.where.includes("all")) out.where = spec.where[0];
  return out;
}

const unclicked = (spec: Operation) => spec.where.map(w => w === "click" ? "click with --at x,y,z on the command line" : w).join(", ");

/** Checks one written step. Returns its target and complete values, or adds to `problems`. */
export function checkStep(label: string, written: Record<string, unknown>, parts: string[], hasClick: boolean, problems: Problem[]): { target: Target; values: Values } | undefined {
  const op = written.op as string, spec = typeof op === "string" && Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : undefined;
  if (!spec) {
    problems.push({ step: label, field: "op", value: op, message: `There is no operation ${JSON.stringify(op)}.`, allowed: Object.keys(OPERATIONS).join(", "),
      example: { op: "flatten", where: "top", amount: 0.8 } });
    return;
  }
  const found: Problem[] = [], target: Target = {}, values: Values = {};
  const bad = (field: string, message: string, range?: string) => found.push({ step: label, field, value: written[field], message, allowed: range });
  for (const [key, value] of Object.entries(written)) {
    if (key === "op" || value === undefined || value === null) continue;
    if (key === "part") {
      if (value === "") continue;
      const names = typeof value !== "string" ? [] : parts.includes(value) ? [value] : parts.filter(p => p.toLowerCase() === value.toLowerCase());
      if (!names.length) bad(key, `The object has no part ${JSON.stringify(value)}.`, parts.join(", ") + ", or no part for the whole object");
      else if (names.length > 1) bad(key, `Use the exact name of one part instead of ${JSON.stringify(value)}.`, names.join(", "));
      else target.part = names[0];
    } else if (key === "where") {
      if (!spec.where.includes(value as Where)) bad(key, `${op} can't work on ${JSON.stringify(value)}.`, spec.where.join(", "));
      else if (value === "click" && !hasClick) bad(key, "Nothing was clicked, so there is no clicked spot.", unclicked(spec));
      else target.where = value as Where;
    } else if ((key === "above" || key === "below") && spec.whole) {
      // 0 and 1 are the ends: no limit at all.
      if (value !== (key === "above" ? 0 : 1)) bad(key, `${op} works on whole parts and can't stop at a height.`, "a part, or no limit");
    } else if (key === "above" || key === "below") {
      if (typeof value !== "number" || !(value >= 0 && value <= 1)) bad(key, `${key} is ${JSON.stringify(value)}.`, "0 (bottom) to 1 (top)");
      else target[key] = value;
    } else if (!Object.hasOwn(spec.params, key)) {
      bad(key, `${op} has no value called ${JSON.stringify(key)}.`, Object.keys(spec.params).concat(TARGET).join(", "));
    } else {
      const p = spec.params[key];
      if (!fits(p, value)) bad(key, `${key} is ${JSON.stringify(value)}.`, allowed(p));
      else values[key] = p.kind === "color" ? String(value).toLowerCase() : value as number | string;
    }
  }
  if (target.where === undefined && !found.some(f => f.field === "where")) {
    if (spec.where[0] !== "click" || hasClick) target.where = spec.where[0];
    else bad("where", `${op} needs to know where.`, unclicked(spec));
  }
  const crossed = (target.above ?? 0) >= (target.below ?? 1);
  if (crossed) bad(target.above === undefined ? "below" : "above", "Nothing lies between those heights: above has to be less than below.", "above from 0 to less than below, below up to 1, such as above 0.3 and below 0.7");
  if (found.length) {
    // Either height can be the wrong one, so the example has neither.
    const example = corrected(op, written, new Set([...found.map(f => f.field!), ...(crossed ? ["above", "below"] : [])]));
    if (example.where === "click" && !hasClick) example.where = spec.where.find(w => w !== "click");
    problems.push(...found.map(f => ({ ...f, example })));
    return;
  }
  for (const [name, p] of Object.entries(spec.params)) values[name] ??= p.default;
  return { target, values };
}

const FIELDS = ["add", "change", "remove"] as const, EXAMPLE: Plan = { add: [{ op: "flatten", where: "top" }] };

/** Throws when this is no plan at all, or has a field that would be skipped without a word. */
function checkPlan(plan: Plan) {
  const wrong = (message: string, more: Partial<Problem> = {}) => { throw new PlanError([{ step: "plan", value: plan, message, example: EXAMPLE, ...more }]); };
  if (Array.isArray(plan)) wrong("A plan is an object, not a list. Put a list of steps into its field add.");
  if (!plan || typeof plan !== "object") wrong(`A plan is an object, not ${JSON.stringify(plan)}.`);
  if ("op" in plan) wrong("This is a single step. Put it into a plan's list add, or give it as --step on the command line.", { field: "op" });
  const unknown = Object.keys(plan).filter(k => !(FIELDS as readonly string[]).includes(k));
  if (unknown.length) wrong(`A plan has no field ${unknown.map(k => JSON.stringify(k)).join(" or ")}.`, { field: unknown[0], value: plan[unknown[0] as keyof Plan], allowed: FIELDS.join(", ") });
}

/** The list after a plan. Throws a PlanError, and leaves the list alone, when any part of the plan is wrong. */
export function applyPlan(steps: Step[], plan: Plan, parts: string[], place: Place = {}): Step[] {
  checkPlan(plan);
  const problems: Problem[] = [], next = steps.map(s => ({ ...s, values: { ...s.values } }));
  const known = steps.map(s => s.id).join(", ") || "none: the object has no edits yet";
  // What a change of a step looks like, and a plan that has such a field.
  const changeOf = (s: Step) => { const [name] = Object.keys(OPERATIONS[s.op].params); return { step: s.id, [name]: s.values[name] }; };
  const planWith = (field: string): Plan => steps[0] && field === "remove" ? { remove: [steps[0].id] } : field === "change" && steps[0] ? { change: [changeOf(steps[0])] } : EXAMPLE;
  const ids = new Set(steps.map(s => s.id));
  for (const name of FIELDS) {
    if (plan[name] !== undefined && !Array.isArray(plan[name])) problems.push({ step: "plan", field: name, value: plan[name], message: `${name} has to be a list.`, example: planWith(name) });
  }
  if (problems.length) throw new PlanError(problems);
  const fresh = (op: string) => { let n = 1; while (ids.has(op + n)) n++; ids.add(op + n); return { id: op + n, n }; };
  const find = (id: string, field: string, verb: string, example: unknown) => {
    const i = next.findIndex(s => s.id === id);
    if (i < 0) problems.push({ step: String(id), field, value: id, message: `There is no step ${JSON.stringify(id)} to ${verb}.`, allowed: known, example });
    return i;
  };
  for (const id of plan.remove ?? []) {
    const i = find(id, "remove", "remove", planWith("remove"));
    if (i >= 0) next.splice(i, 1);
  }
  for (const [i, change] of (plan.change ?? []).entries()) {
    if (!change || typeof change !== "object") { problems.push({ step: `change ${i + 1}`, field: "change", value: change, message: "A change has to be an object.", example: steps[0] ? changeOf(steps[0]) : EXAMPLE }); continue; }
    // Many models fill in every field, with null for what they have nothing to say about.
    const { step: id, op, ...fields } = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== null)) as typeof change;
    const s: Step | undefined = next[find(id, "step", "change", steps[0] ? changeOf(steps.find(t => t.op === String(id).replace(/\d+$/, "")) ?? steps[0]) : EXAMPLE)];
    if (!s) continue;
    if (op !== undefined && op !== s.op) {
      // One that is there, at a place that needs no click.
      const other = Object.hasOwn(OPERATIONS, String(op)) ? { op: op as string, where: OPERATIONS[op as string].where.find(w => w !== "click") } : EXAMPLE.add![0];
      problems.push({ step: id, field: "op", value: op, message: `${id} is a ${s.op}, and a change can't make another operation of it. Remove it and add the other one.`, allowed: `${s.op}, or no op`, example: { remove: [id], add: [other] } });
      continue;
    }
    const written = { op: s.op, part: s.part, where: s.where, above: s.above, below: s.below, ...s.values, ...fields };
    const found: Problem[] = [], checked = checkStep(id, written, s.part && fields.part === undefined ? [...parts, s.part] : parts, !!(place.at ?? s.at), found);
    if (!checked) {
      // The step put right, but only what the change is about.
      const keep = new Set([...Object.keys(fields), ...found.map(f => f.field!)]);
      const right = Object.fromEntries(Object.entries(found[0].example as WrittenStep).filter(([k]) => k !== "op" && keep.has(k)));
      problems.push(...found.map(f => ({ ...f, example: Object.keys(right).length ? { step: id, ...right } : changeOf(s) })));
      continue;
    }
    // A spot that is given anew.
    const spot = fields.where === "click" && place.at && String([place.at, place.facing]) !== String([s.at, s.facing]);
    if (!spot && TARGET.every(k => checked.target[k as keyof Target] === s[k as keyof Target]) && Object.entries(checked.values).every(([k, v]) => s.values[k] === v)) continue;
    for (const key of TARGET) delete s[key as keyof Target];
    Object.assign(s, checked.target);
    s.values = checked.values;
    if (checked.target.where === "click" && (spot || !s.at)) Object.assign(s, { at: place.at, facing: place.facing });
  }
  for (const [i, written] of (plan.add ?? []).entries()) {
    const label = `step ${i + 1} (${written?.op ?? "no op"})`;
    if (!written || typeof written !== "object") { problems.push({ step: label, value: written, message: "A step has to be an object.", example: EXAMPLE.add![0] }); continue; }
    const checked = checkStep(label, written, parts, !!place.at, problems);
    if (!checked) continue;
    const { id, n } = fresh(written.op), { target, values } = checked;
    next.push({ id, op: written.op, ...target, values, up: place.up ?? [0, 1, 0], seed: 1 + n * 101 & 0xffff, ...(target.where === "click" ? { at: place.at, facing: place.facing } : {}) });
  }
  if (problems.length) throw new PlanError(problems);
  return next;
}

const numbers = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite), direction = (v: unknown) => numbers(v) && (v as Vec3).some(n => n);

/** Throws unless these are steps as applyPlan makes them: each passes the check of a new one, and has nothing else in it. */
export function checkSteps(steps: Step[]) {
  const problems: Problem[] = [], ids = new Set<unknown>();
  for (const [i, step] of steps.entries()) {
    const { id, op, values, up, seed, at, facing, ...target } = Object(step) as Step, label = typeof id === "string" ? id : `step ${i + 1}`;
    const spot = at && { at, facing }, checked = checkStep(label, { ...values, ...target, op }, target.part ? [target.part] : [], !!at, problems);
    if (checked && !(isDeepStrictEqual(step, { id: label, op, ...checked.target, values: checked.values, up, seed, ...spot })
      && !ids.has(id) && direction(up) && Number.isSafeInteger(seed) && (!at || numbers(at) && direction(facing)))) problems.push({ step: label, message: "This ThreeRT makes no such step." });
    ids.add(id);
  }
  // The examples are for somebody who writes a plan.
  if (problems.length) throw new PlanError(problems.map(({ example, ...p }) => p));
}

export interface Result { model: Model; warnings: { step: string; message: string }[] }

/** Runs a list of steps. The same steps and source give the same mesh in every process. */
export function evaluate(source: Model, steps: Step[]): Result {
  const warnings: Result["warnings"] = [];
  if (!steps.length) return { model: source, warnings };
  const body = new Body(source);
  for (const s of steps) {
    body.orient(s.up);
    // The file may have been exported again since the step was made.
    if (!body.limbsOf(s.part).length) {
      warnings.push({ step: s.id, message: `the file has ${s.part ? "no part " + s.part : "no parts"} any more, so this step changed nothing` });
      continue;
    }
    const join = OPERATIONS[s.op].form && body.release(body.limbsOf(s.part));
    OPERATIONS[s.op].run({
      body, target: s, seed: s.seed, at: s.at, facing: s.facing && normalize(s.facing),
      n: name => s.values[name] as number, s: name => String(s.values[name]),
      warn: message => warnings.push({ step: s.id, message }),
    });
    if (join) join();
  }
  return { model: body.finish(source), warnings };
}

/** What changed, in numbers. */
export function measureChange(before: Model, after: Model) {
  const size = (m: Model) => {
    const { min, max } = new Body(m).bounds();
    return max.map((v, i) => +(v - min[i]).toFixed(4)) as Vec3;
  };
  // The two were worked out one by one, so what is equal need not be the same object.
  const same = (a?: ArrayLike<number>, b?: ArrayLike<number>) => a === b || a?.length === b?.length && Array.prototype.every.call(a, (v, i) => v === b![i]);
  const alike = (a: Part, b: Part) => a === b || JSON.stringify([a.look, a.stretch]) === JSON.stringify([b.look, b.stretch]) && (["position", "index", "normal", "color", "paint"] as const).every(k => same(a[k], b[k]))
    && a.rest.every((r, i) => same(r.array, b.rest[i].array)) && a.targets.every((t, i) => Object.keys(t).every(k => same(t[k], b.targets[i][k])));
  const count = (m: Model) => ({ vertices: m.parts.reduce((n, p) => n + p.position.length / 3, 0), triangles: m.parts.reduce((n, p) => n + p.index.length / 3, 0) });
  return {
    size: { before: size(before), after: size(after) }, ...count(after), verticesBefore: count(before).vertices,
    partsChanged: [...new Set(after.parts.filter((p, i) => !alike(p, before.parts[i])).map(p => p.name))],
  };
}
