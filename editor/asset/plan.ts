// Plans: what an edit asks for, checked as a whole before anything changes.
//
// A plan adds steps, changes the values of steps that are already there, or removes them. It applies completely or
// not at all. Every refusal names the step, the bad value, what is allowed, and a corrected step that passes.
import { isDeepStrictEqual } from "node:util";
import { Body, type Model, type Part, type Vec3 } from "./model.ts";
import { OPERATIONS, type Param, type Target, type Values } from "./ops.ts";

/** One operation of an asset's list. `up`: which way is up, in the asset's own space. */
export interface Step extends Target { id: string; op: string; values: Values; up: Vec3 }

/** A step as a person or an LLM writes it: the operation, its target and its values side by side. */
export type WrittenStep = { op: string } & Record<string, unknown>;
export interface Plan { add?: WrittenStep[]; change?: ({ step: string } & Record<string, unknown>)[]; remove?: string[] }

/** `example` is what belongs in the place of the bad value: a step, a change, or a whole plan when a field of the plan is wrong. */
interface Problem { step: string; field?: string; message: string; allowed?: string; example?: unknown }
export class PlanError extends Error {
  readonly problems: Problem[];
  constructor(problems: Problem[]) {
    super(problems.map(p => `${p.step}: ${p.message}${p.allowed ? ` Allowed: ${p.allowed}.` : ""}` +
      (p.example ? ` For example ${JSON.stringify(p.example)}.` : "")).join("\n"));
    this.problems = problems;
  }
}

export const allowed = (p: Param) => p.kind === "number" ? `${p.min} to ${p.max} (${p.unit})` : "a colour such as #8a4b2f";
/** Whether an operation takes this value. */
const fits = (p: Param, value: unknown) => p.kind === "number" ? typeof value === "number" && value >= p.min && value <= p.max : typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** What nobody finds here, said where somebody looks for it. */
export const REACH = `Each works on the whole object, or on one whole part with "part": a part's name. Nothing here changes only a place on a part, or a form beyond the size.`;

/** A step that passes: the written one with every bad field put right. */
function corrected(op: string, given: Record<string, unknown>, bad: Set<string>): WrittenStep {
  const out: WrittenStep = { op }, { params } = OPERATIONS[op];
  for (const [key, value] of Object.entries(given)) {
    const p = Object.hasOwn(params, key) ? params[key] : undefined;
    if (!bad.has(key) && (p || key === "part")) out[key] = value;
    else if (p) out[key] = p.kind === "number" && typeof value === "number" ? Math.min(p.max, Math.max(p.min, value)) : p.default ?? (p.kind === "number" ? p.max : "#808080");
  }
  return out;
}

/** Checks one written step. Returns its target and complete values, or adds to `problems`. */
function checkStep(label: string, written: Record<string, unknown>, parts: string[], problems: Problem[]): { target: Target; values: Values } | undefined {
  const op = written.op as string, spec = typeof op === "string" && Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : undefined;
  if (!spec) {
    problems.push({ step: label, field: "op", message: `There is no operation ${JSON.stringify(op)}. ${REACH}`, allowed: Object.keys(OPERATIONS).join(", "), example: EXAMPLE.add![0] });
    return;
  }
  const found: Problem[] = [], target: Target = {}, values: Values = {};
  const bad = (field: string, message: string, range: string) => found.push({ step: label, field, message, allowed: range });
  for (const [key, value] of Object.entries(written)) {
    if (key === "op" || value === undefined || value === null) continue;
    if (key === "part") {
      if (value === "") continue;
      const names = typeof value !== "string" ? [] : parts.includes(value) ? [value] : parts.filter(p => p.toLowerCase() === value.toLowerCase());
      if (!names.length) bad(key, `The object has no part ${JSON.stringify(value)}.`, parts.join(", ") + ", or no part for the whole object");
      else if (names.length > 1) bad(key, `Use the exact name of one part instead of ${JSON.stringify(value)}.`, names.join(", "));
      else target.part = names[0];
    } else if (!Object.hasOwn(spec.params, key)) {
      bad(key, `${op} has no value called ${JSON.stringify(key)}. ${REACH}`, [...Object.keys(spec.params), "part"].join(", "));
    } else {
      const p = spec.params[key];
      if (!fits(p, value)) bad(key, `${key} is ${JSON.stringify(value)}.`, allowed(p));
      else values[key] = p.kind === "color" ? String(value).toLowerCase() : value as number;
    }
  }
  if (found.length) {
    const example = corrected(op, written, new Set(found.map(f => f.field!)));
    problems.push(...found.map(f => ({ ...f, example })));
    return;
  }
  for (const [name, p] of Object.entries(spec.params)) if (p.default !== undefined) values[name] ??= p.default;
  return { target, values };
}

const FIELDS = ["add", "change", "remove"] as const, EXAMPLE: Plan = { add: [{ op: "scale", height: 1.5 }] };

/** Throws when this is no plan at all, or has a field that would be skipped without a word. */
function checkPlan(plan: Plan) {
  const wrong = (message: string, more: Partial<Problem> = {}) => { throw new PlanError([{ step: "plan", message, example: EXAMPLE, ...more }]); };
  if (Array.isArray(plan)) wrong("A plan is an object, not a list. Put a list of steps into its field add.");
  if (!plan || typeof plan !== "object") wrong(`A plan is an object, not ${JSON.stringify(plan)}.`);
  if ("op" in plan) wrong("This is a single step. Put it into a plan's list add, or give it as --step on the command line.", { field: "op" });
  const unknown = Object.keys(plan).filter(k => !(FIELDS as readonly string[]).includes(k));
  if (unknown.length) wrong(`A plan has no field ${unknown.map(k => JSON.stringify(k)).join(" or ")}.`, { field: unknown[0], allowed: FIELDS.join(", ") });
}

/** The list after a plan. Throws a PlanError, and leaves the list alone, when any part of the plan is wrong. `up` is for new steps. */
export function applyPlan(steps: Step[], plan: Plan, parts: string[], up?: Vec3): Step[] {
  checkPlan(plan);
  const problems: Problem[] = [], next = [...steps], ids = new Set(steps.map(s => s.id));
  // What a change of a step looks like, and a plan that has such a field.
  const changeOf = (s: Step) => ({ step: s.id, ...Object.fromEntries(Object.entries(s.values).slice(0, 1)) });
  const planWith = (field: string): Plan => steps[0] && field === "remove" ? { remove: [steps[0].id] } : field === "change" && steps[0] ? { change: [changeOf(steps[0])] } : EXAMPLE;
  for (const name of FIELDS) {
    if (plan[name] !== undefined && !Array.isArray(plan[name])) problems.push({ step: "plan", field: name, message: `${name} has to be a list.`, example: planWith(name) });
  }
  if (problems.length) throw new PlanError(problems);
  const fresh = (op: string) => { let n = 1; while (ids.has(op + n)) n++; ids.add(op + n); return op + n; };
  const find = (id: string, field: string, verb: string, example: unknown) => {
    const i = next.findIndex(s => s.id === id);
    if (i < 0) problems.push({ step: String(id), field, message: `There is no step ${JSON.stringify(id)} to ${verb}.`, allowed: steps.map(s => s.id).join(", ") || "none: the object has no edits yet", example });
    return i;
  };
  for (const id of plan.remove ?? []) {
    const i = find(id, "remove", "remove", planWith("remove"));
    if (i >= 0) next.splice(i, 1);
  }
  for (const [n, change] of (plan.change ?? []).entries()) {
    if (!change || typeof change !== "object") { problems.push({ step: `change ${n + 1}`, field: "change", message: "A change has to be an object.", example: steps[0] ? changeOf(steps[0]) : EXAMPLE }); continue; }
    // Many models fill in every field, with null for what they have nothing to say about.
    const { step: id, op, ...fields } = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== null)) as typeof change;
    const i = find(id, "step", "change", steps[0] ? changeOf(steps.find(t => t.op === String(id).replace(/\d+$/, "")) ?? steps[0]) : EXAMPLE), s = next[i];
    if (!s) continue;
    if (op !== undefined && op !== s.op) {
      const other = Object.hasOwn(OPERATIONS, String(op)) ? { op } : EXAMPLE.add![0];
      problems.push({ step: id, field: "op", message: `${id} is a ${s.op}, and a change can't make another operation of it. Remove it and add the other one.`, allowed: `${s.op}, or no op`, example: { remove: [id], add: [other] } });
      continue;
    }
    const { part, ...own } = s, found: Problem[] = [], checked = checkStep(id, { op: s.op, part, ...s.values, ...fields }, part && fields.part === undefined ? [...parts, part] : parts, found);
    if (!checked) {
      // The step put right, but only what the change is about.
      const right = Object.fromEntries(Object.entries(found[0].example as WrittenStep).filter(([k]) => k !== "op" && Object.hasOwn(fields, k)));
      problems.push(...found.map(f => ({ ...f, example: Object.keys(right).length ? { step: id, ...right } : changeOf(s) })));
      continue;
    }
    next[i] = { ...own, ...checked.target, values: checked.values };
  }
  for (const [i, written] of (plan.add ?? []).entries()) {
    const label = `step ${i + 1} (${written?.op ?? "no op"})`;
    if (!written || typeof written !== "object") { problems.push({ step: label, message: "A step has to be an object.", example: EXAMPLE.add![0] }); continue; }
    const checked = checkStep(label, written, parts, problems);
    if (checked) next.push({ id: fresh(written.op), op: written.op, ...checked.target, values: checked.values, up: up ?? [0, 1, 0] });
  }
  if (problems.length) throw new PlanError(problems);
  if (up && !plan.add?.some(s => OPERATIONS[s.op].upright)) throw new PlanError([{ step: "plan", message: `--up is for new steps that ask for it (${Object.keys(OPERATIONS).filter(op => OPERATIONS[op].upright).join(", ")}), and this plan has none. Steps that are there already keep the way up that they have.` }]);
  return next;
}

/** Throws unless these are steps as applyPlan makes them: each passes the check of a new one, and has nothing else in it. */
export function checkSteps(steps: Step[]) {
  const problems: Problem[] = [], ids = new Set<unknown>();
  for (const [i, step] of steps.entries()) {
    const { id, op, values, up, ...target } = Object(step) as Step, label = typeof id === "string" ? id : `step ${i + 1}`;
    const checked = checkStep(label, { ...values, ...target, op }, target.part ? [target.part] : [], problems);
    const direction = Array.isArray(up) && up.length === 3 && up.every(Number.isFinite) && up.some(n => n);
    if (checked && !(isDeepStrictEqual(step, { id: label, op, ...checked.target, values: checked.values, up }) && !ids.has(id) && direction)) problems.push({ step: label, message: "This ThreeRT makes no such step." });
    ids.add(id);
  }
  // The examples are for somebody who writes a plan.
  if (problems.length) throw new PlanError(problems.map(({ example, ...p }) => p));
}

interface Result { model: Model; warnings: { step: string; message: string }[] }

/** Runs a list of steps. The same steps and source give the same mesh in every process. */
export function evaluate(source: Model, steps: Step[]): Result {
  const warnings: Result["warnings"] = [], body = new Body(source);
  for (const s of steps) {
    const parts = body.partsOf(s.part), warn = (message: string) => { warnings.push({ step: s.id, message }); };
    // The file may have been exported again since the step was made.
    if (!parts.length) { warn(`the file has ${s.part ? "no part " + s.part : "no parts"} any more, so this step changed nothing`); continue; }
    body.orient(s.up);
    OPERATIONS[s.op].run({ body, target: s, parts, values: s.values, n: name => s.values[name] as number, warn });
  }
  return { model: body.finish(source), warnings };
}

/** What changed, in numbers. */
export function measureChange(before: Model, after: Model) {
  const size = (m: Model) => { const { min, max } = new Body(m).bounds(); return max.map((v, i) => +(v - min[i]).toFixed(4)) as Vec3; };
  // The two were worked out one by one, so what is equal need not be the same object.
  const same = (a?: ArrayLike<number>, b?: ArrayLike<number>) => a === b || a?.length === b?.length && Array.prototype.every.call(a, (v, i) => v === b![i]);
  const alike = (a: Part, b: Part) => a === b || isDeepStrictEqual([a.look, a.stretch, a.targets], [b.look, b.stretch, b.targets]) && (["position", "color", "paint"] as const).every(k => same(a[k], b[k]));
  return { size: { before: size(before), after: size(after) }, partsChanged: [...new Set(after.parts.filter((p, i) => !alike(p, before.parts[i])).map(p => p.name))] };
}
