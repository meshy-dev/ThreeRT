// Plans: what an edit asks for, checked as a whole before anything changes.
//
// A plan adds steps, changes the values of steps that are already there, or removes them. It applies completely or
// not at all. Every refusal names the step, the bad value, what is allowed, and a corrected step that passes.
import { Body, type Model, type Vec3 } from "./edit-model.ts";
import { OPERATIONS, type Param, type Target, type Values, type Where } from "./edit-ops.ts";

/** One operation of an asset's list. */
export interface Step extends Target {
  id: string; op: string; values: Values;
  /** The copies it applies to. Absent: all of them. */
  on?: string[];
  /** Copies that went their own way after an edit of all of them. */
  except?: string[];
  /** The parts (by id) that make up the object, where a game shows only some of a file's parts together. */
  within?: string[];
  seed: number;
  /** Which way is up for the clicked copy, in the asset's own space. `ups` holds copies that stand differently. */
  up: Vec3; ups?: Record<string, Vec3>;
  at?: Vec3; facing?: Vec3; right?: Vec3; away?: Vec3;
}
/** Whether a step shapes this copy. */
export const applies = (s: Step, copy?: string) => (!s.on || (copy !== undefined && s.on.includes(copy))) && !(copy !== undefined && s.except?.includes(copy));

/** Where and on what the player clicked. */
export interface Place { on?: string[]; within?: string[]; up?: Vec3; ups?: Record<string, Vec3>; at?: Vec3; facing?: Vec3; right?: Vec3; away?: Vec3; seed?: number }
export interface Slider { step: string; param: string; label: string }
/** A step as a person or an LLM writes it: the operation, its target and its values side by side. */
export type WrittenStep = { op: string } & Record<string, unknown>;
export interface Plan {
  add?: WrittenStep[]; change?: ({ step: string } & Record<string, unknown>)[]; remove?: string[];
  sliders?: { step?: string; param?: string; label?: string }[];
  /** What the note asked for and this can't do. */
  cannot?: string;
}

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

/** Checks one written step. Returns its target and complete values, or adds to `problems`. */
export function checkStep(label: string, written: Record<string, unknown>, parts: string[], hasClick: boolean, problems: Problem[]):
    { target: Target; values: Values } | undefined {
  const op = written.op as string, spec = Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : undefined;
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
      const name = parts.find(p => p.toLowerCase() === String(value).toLowerCase());
      if (name === undefined) bad(key, `The object has no part ${JSON.stringify(value)}.`, parts.join(", ") + ", or no part for the whole object");
      else target.part = name;
    } else if (key === "where") {
      if (!spec.where.includes(value as Where)) bad(key, `${op} can't work on ${JSON.stringify(value)}.`, spec.where.join(", "));
      else if (value === "click" && !hasClick) bad(key, "Nothing was clicked, so there is no clicked spot.", spec.where.filter(w => w !== "click").join(", ") || "--at x,y,z on the command line");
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
      const fits = p.kind === "number" ? typeof value === "number" && value >= p.min && value <= p.max
        : p.kind === "choice" ? p.choices.includes(value as string) : /^#[0-9a-f]{6}$/i.test(String(value));
      if (!fits) bad(key, `${key} is ${JSON.stringify(value)}.`, allowed(p));
      else values[key] = p.kind === "color" ? String(value).toLowerCase() : value as number | string;
    }
  }
  if (target.where === undefined && !found.some(f => f.field === "where")) {
    if (spec.where[0] !== "click" || hasClick) target.where = spec.where[0];
    else bad("where", `${op} needs to know where.`, spec.where.filter(w => w !== "click").join(", "));
  }
  if (target.above !== undefined && target.below !== undefined && target.above >= target.below) bad("above", "above has to be less than below.", "above 0.3, below 0.7");
  if (found.length) {
    const example = corrected(op, written, new Set(found.map(f => f.field!)));
    if (example.where === "click" && !hasClick) example.where = spec.where.find(w => w !== "click");
    problems.push(...found.map(f => ({ ...f, example })));
    return;
  }
  for (const [name, p] of Object.entries(spec.params)) values[name] ??= p.default;
  return { target, values };
}

/** The list after a plan. Throws a PlanError, and leaves the list alone, when any part of the plan is wrong. */
export function applyPlan(steps: Step[], plan: Plan, parts: string[], place: Place = {}): Step[] {
  const problems: Problem[] = [], next = steps.map(s => ({ ...s, values: { ...s.values } }));
  const known = () => next.length ? next.map(s => s.id).join(", ") : "none: the object has no edits yet";
  const ids = new Set(steps.map(s => s.id));
  for (const name of ["add", "change", "remove"] as const) {
    if (plan[name] !== undefined && !Array.isArray(plan[name])) problems.push({ step: "plan", field: name, message: `${name} has to be a list.` });
  }
  if (problems.length) throw new PlanError(problems);
  const fresh = (op: string) => { let n = 1; while (ids.has(op + n)) n++; ids.add(op + n); return { id: op + n, n }; };
  // "Only this one" can touch a step that all copies share. This copy then gets a step of its own.
  const { on } = place;
  const mine = (id: string) => on ? next.findIndex(s => s.id === id && on.some(c => applies(s, c))) : next.findIndex(s => s.id === id);
  const shared = (s: Step) => !!on && (!s.on || s.on.some(c => !on.includes(c)));
  const leave = (s: Step) => { if (s.on) s.on = s.on.filter(c => !on!.includes(c)); else s.except = [...s.except ?? [], ...on!]; };
  for (const id of plan.remove ?? []) {
    const i = mine(id);
    if (i < 0) problems.push({ step: String(id), field: "remove", value: id, message: `There is no step ${JSON.stringify(id)} to remove.`, allowed: known() });
    else if (shared(next[i])) leave(next[i]);
    else next.splice(i, 1);
  }
  for (const change of plan.change ?? []) {
    let s: Step | undefined = next[mine(change.step)];
    const { step: id, ...fields } = change;
    if (!s) { problems.push({ step: String(id), field: "step", value: id, message: `There is no step ${JSON.stringify(id)} to change.`, allowed: known() }); continue; }
    const written = { op: s.op, part: s.part, where: s.where, above: s.above, below: s.below, ...s.values, ...fields };
    const checked = checkStep(id, written, parts, !!(place.at ?? s.at), problems);
    if (!checked) continue;
    if (shared(s)) {
      const { except, ...rest } = s, own: Step = { ...rest, id: fresh(s.op).id, on: on!, values: { ...s.values } };
      leave(s);
      next.splice(next.indexOf(s) + 1, 0, own);
      s = own;
    }
    for (const key of TARGET) delete s[key as keyof Target];
    Object.assign(s, checked.target);
    s.values = checked.values;
    if (checked.target.where === "click" && !s.at) Object.assign(s, { at: place.at, facing: place.facing });
  }
  for (const [i, written] of (plan.add ?? []).entries()) {
    const label = `step ${i + 1} (${written?.op ?? "no op"})`;
    if (!written || typeof written !== "object") { problems.push({ step: label, message: "A step has to be an object." }); continue; }
    const checked = checkStep(label, written, parts, !!place.at, problems);
    if (!checked) continue;
    const { id, n } = fresh(written.op), { target, values } = checked;
    next.push({ id, op: written.op, ...target, values, ...(place.on ? { on: place.on } : {}), ...(place.within ? { within: place.within } : {}), up: place.up ?? [0, 1, 0],
      seed: ((place.seed ?? 1) + n * 101) & 0xffff, ...(place.ups && Object.keys(place.ups).length ? { ups: place.ups } : {}),
      ...(target.where === "click" ? { at: place.at, facing: place.facing } : {}),
      ...(written.op === "lean" ? { right: place.right ?? [1, 0, 0], away: place.away ?? [0, 0, -1] } : {}) });
  }
  if (problems.length) throw new PlanError(problems);
  return next;
}

/** The sliders a plan asked for, limited to numbers that exist, filled up with the values people adjust most. */
export function slidersFor(steps: Step[], before: Step[], plan: Plan): Slider[] {
  const old = new Map(before.map(s => [s.id, JSON.stringify(s)])), fresh = steps.filter(s => old.get(s.id) !== JSON.stringify(s));
  const out: Slider[] = [];
  const add = (s: Step | undefined, param: string | undefined, label?: string) => {
    if (!s || !param || OPERATIONS[s.op].params[param]?.kind !== "number" || out.length >= 5) return;
    if (!out.some(o => o.step === s.id && o.param === param)) out.push({ step: s.id, param, label: label?.slice(0, 40) || sliderName(s, param) });
  };
  for (const s of plan.sliders ?? []) add(fresh.find(f => f.id === s.step) ?? fresh.find(f => f.op === s.step) ?? fresh[Number(s.step) - 1], s.param, s.label);
  // First the main amount of every new step, then the others while there are few.
  if (out.length < 2) for (const round of [0, 1]) for (const s of fresh) {
    const names = Object.keys(OPERATIONS[s.op].params).filter(n => OPERATIONS[s.op].params[n].kind === "number");
    const main = names.filter(n => s.values[n] !== (OPERATIONS[s.op].params[n] as { default: number }).default);
    add(s, [...main, ...names.filter(n => !main.includes(n))][round]);
  }
  return out;
}
const sliderName = (s: Step, param: string) => {
  const thing = s.op === "cover" ? String(s.values.with) : s.op;
  return (s.part ? s.part + ": " : "") + thing + " " + param;
};

export interface Result { model: Model; warnings: { step: string; message: string }[] }

/** Runs the steps that concern one copy. The same steps and source give the same mesh in the game and in the CLI. */
export function evaluate(source: Model, steps: Step[], copy?: string, cache?: StepCache): Result {
  const warnings: Result["warnings"] = [];
  const mine = steps.filter(s => applies(s, copy));
  if (!mine.length) return { model: source, warnings };
  let start = 0, body: Body | undefined;
  const keys: string[] = [];
  for (const s of mine) keys.push((keys.at(-1) ?? "") + JSON.stringify([s.op, s.part, s.within, s.where, s.above, s.below, s.values, s.seed, upFor(s, copy), s.at, s.facing, s.right, s.away]));
  if (cache) for (let i = keys.length; i > 0 && !body; i--) if (cache.key === keys[i - 1]) { body = cache.body!.clone(); start = i; }
  body ??= new Body(source);
  for (let i = start; i < mine.length; i++) {
    const s = mine[i];
    // The state before the last step is what a slider on it starts from every time.
    if (cache && i === mine.length - 1 && i > start) { cache.key = keys[i - 1]; cache.body = body.clone(); }
    body.orient(upFor(s, copy));
    body.within = s.within;
    OPERATIONS[s.op].run({
      body, target: s, seed: s.seed, at: s.at, facing: s.facing, right: s.right ?? [1, 0, 0], away: s.away ?? [0, 0, -1],
      n: name => s.values[name] as number, s: name => String(s.values[name]),
      warn: message => warnings.push({ step: s.id, message }),
    });
  }
  return { model: body.finish(source), warnings };
}
export interface StepCache { key?: string; body?: Body }

const upFor = (s: Step, copy?: string) => (copy !== undefined && s.ups?.[copy]) || s.up;

/** Names the version of a copy: copies with the same name have the same mesh. */
export function variant(steps: Step[], copy?: string): string {
  return JSON.stringify(steps.filter(s => applies(s, copy)).map(s => [s.id, s.op, s.values, s.part, s.within, s.where, s.above, s.below, s.at, upFor(s, copy), s.facing, s.right, s.away, s.seed]));
}

/** What changed, in numbers. */
export function measureChange(before: Model, after: Model) {
  const size = (m: Model) => {
    const { min, max } = new Body(m).bounds();
    return max.map((v, i) => +(v - min[i]).toFixed(4)) as Vec3;
  };
  const count = (m: Model) => ({ vertices: m.parts.reduce((n, p) => n + p.position.length / 3, 0), triangles: m.parts.reduce((n, p) => n + p.index.length / 3, 0) });
  return {
    size: { before: size(before), after: size(after) }, ...count(after), verticesBefore: count(before).vertices,
    partsChanged: [...new Set(after.parts.filter((p, i) => p !== before.parts[i]).map(p => p.name))],
  };
}
