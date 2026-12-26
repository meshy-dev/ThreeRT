// Plans: what an edit asks for, checked as a whole before anything changes.
//
// A plan adds steps, changes the values of steps that are already there, or removes them. It applies completely or
// not at all. Every refusal names the step, the bad value, what is allowed, and a corrected step that passes.
import { Body, hexToLinear, hexToPlain, type Model, type Part, type Vec3 } from "./model.ts";
import { hasParts } from "./parts.ts";
import { OPERATIONS, type Param, type Target, type Values, type Where } from "./ops.ts";

/** One operation of an asset's list. */
export interface Step extends Target {
  id: string; op: string; values: Values;
  /** The file in edits/parts that a "replace" takes its parts from, by its name. */
  file?: string;
  /** The copies it applies to. Absent: all of them. */
  on?: string[];
  /** Copies that went their own way after an edit of all of them. */
  except?: string[];
  /** The parts (by id) that make up the object, where a game shows only some of a file's parts together. */
  within?: string[];
  seed: number;
  /** Which way is up for the clicked copy, in the asset's own space. `ups` holds copies that stand differently. */
  up: Vec3; ups?: Record<string, Vec3>;
  /** The game shows its colours as the numbers they are, so this step's go in like that. */
  plain?: true;
  /** The player's right and away. For a step about the scene, such as a move, in the world. */
  at?: Vec3; facing?: Vec3; right?: Vec3; away?: Vec3;
  /** What a step about the scene is about. Absent: the object that the copy most likely is. */
  thing?: Thing;
}
/** Something that a game can move as one: a mesh, or a group that it is in. `part`: the mesh by its part's id. `up`: how
 *  many parents above it. `nth`: the one of many instances. `about`: the point it turns around, in its own space. `frame`:
 *  how what it hangs in was turned in the world at the note, if it was. It takes the way along when it goes on turning. */
export interface Thing { part: string; up: number; nth?: number; about: Vec3; frame?: Turn }
/** A quaternion: x, y, z, w. */
export type Turn = [number, number, number, number];
/** Whether a step shapes this copy. */
export const applies = (s: Step, copy?: string) => (!s.on || (copy !== undefined && s.on.includes(copy))) && !(copy !== undefined && s.except?.includes(copy));

/** Where and on what the player clicked. */
export interface Place {
  on?: string[]; within?: string[]; up?: Vec3; ups?: Record<string, Vec3>; at?: Vec3; facing?: Vec3; right?: Vec3; away?: Vec3; seed?: number;
  /** Whether the game shows its colours as the numbers they are. Missing: nobody has looked, and the last step says it. */
  plain?: boolean;
  /** The clicked copy. A move is about that one alone, also when the game makes others later, but for `all`. */
  copy?: string; all?: boolean;
  /** The player's right and away in the world, both level. */
  sight?: { right: Vec3; away: Vec3 };
  /** What can move, by the names that a plan has for it. OBJECT is the one that is meant when it gives none. */
  things?: Record<string, Thing>;
  /** The places that the player has pointed out, by name: how far each of the things has to go, in the world, from where
   *  it stands without the moves of this list. */
  spots?: Record<string, Record<string, Vec3>>;
}
export const OBJECT = "object";
/** `mid`: the value it started from, where it goes only so far to both sides of that. */
export interface Slider { step: string; param: string; label: string; mid?: number }
/** A step as a person or an LLM writes it: the operation, its target and its values side by side. */
export type WrittenStep = { op: string } & Record<string, unknown>;
export interface Plan {
  add?: WrittenStep[]; change?: ({ step: string } & Record<string, unknown>)[]; remove?: string[];
  sliders?: { step?: string; param?: string; label?: string }[];
  /** What the note asked for and this can't do. */
  cannot?: string;
}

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
/** What a step about the scene can say besides its values. */
const SCENE = ["to", "what"];
/** Whether a step shapes or paints its asset. The others say where a copy stands. */
export const shapes = (s: Step) => !OPERATIONS[s.op].scene;
/** Whether colours go in as the numbers they are, by the newest step that can tell: a move or a file of parts can't. */
export const plainIn = (steps: Step[]): boolean => !!steps.findLast(s => shapes(s) && !s.file)?.plain;
/** The operations that a plan can ask for. */
export const PLANNED = Object.keys(OPERATIONS).filter(op => !OPERATIONS[op].file);
export const allowed = (p: Param) => p.kind === "number" ? `${p.min} to ${p.max} (${p.unit})`
  : p.kind === "choice" ? p.choices.join(", ") : "a colour such as #8a4b2f";

/** A step that passes: the written one with every bad field put right. */
function corrected(op: string, given: Record<string, unknown>, bad: Set<string>): WrittenStep {
  const out: WrittenStep = { op };
  const spec = OPERATIONS[op];
  for (const [key, value] of Object.entries(given)) {
    if (key === "op" || (!TARGET.includes(key) && !(spec.scene && SCENE.includes(key)) && !spec.params[key]) || (spec.whole && (key === "above" || key === "below")) || (bad.has(key) && SCENE.includes(key))) continue;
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
export function checkStep(label: string, written: Record<string, unknown>, parts: string[], hasClick: boolean, problems: Problem[], { things = {}, spots = {} }: Place = {}):
    { target: Target; values: Values; to?: string; what?: string } | undefined {
  const op = written.op as string, spec = Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op] : undefined;
  if (!spec) {
    problems.push({ step: label, field: "op", value: op, message: `There is no operation ${JSON.stringify(op)}.`, allowed: PLANNED.join(", "),
      example: { op: "flatten", where: "top", amount: 0.8 } });
    return;
  }
  if (spec.file) {
    problems.push({ step: label, field: "op", value: op, message: `${op} takes its parts from a file, which a plan can't bring. Use threert edit ${op} <asset> --with <file.glb>.`, allowed: PLANNED.join(", "), example: EXAMPLE.add![0] });
    return;
  }
  const found: Problem[] = [], target: Target = {}, values: Values = {}, names: { to?: string; what?: string } = {};
  const bad = (field: string, message: string, range?: string) => found.push({ step: label, field, value: written[field], message, allowed: range });
  for (const [key, value] of Object.entries(written)) {
    if (key === "op" || value === undefined || value === null) continue;
    if (spec.scene && SCENE.includes(key)) {
      const known = Object.keys(key === "to" ? spots : things);
      if (key === "what" && value === OBJECT || known.includes(value as string)) names[key as "to" | "what"] = value as string;
      else if (value !== "") bad(key, key === "to" ? `There is no place ${JSON.stringify(value)}.` : `Nothing here is called ${JSON.stringify(value)}.`, known.join(", ") || (key === "to" ? "only numbers: the player has not pointed out a place" : OBJECT));
    } else if (key === "part" && spec.scene) {
      if (value !== "" && parts.length > 1) bad(key, `${op} is about a whole object and can't take a part of it.`, things && Object.keys(things).length > 1 ? `no part. what can be ${Object.keys(things).join(", ")}` : "no part");
    } else if (key === "part") {
      if (value === "") continue;
      const name = parts.find(p => p === value) ?? parts.find(p => p.toLowerCase() === String(value).toLowerCase());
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
      bad(key, `${op} has no value called ${JSON.stringify(key)}.`, Object.keys(spec.params).concat(spec.scene ? SCENE : TARGET).join(", "));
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
  return { target, values, ...names };
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], mm = (v: number) => Math.round(v * 1000) / 1000 || 0;
const RIGHT: Vec3 = [1, 0, 0], AWAY: Vec3 = [0, 0, -1];
/** How far a move goes, in the world as it was at its note. */
export const wayOf = ({ values: v, right = RIGHT, away = AWAY }: Step): Vec3 => [0, 1, 2].map(i => right[i] * (v.right as number) + away[i] * (v.away as number) + (i === 1 ? v.up as number : 0)) as Vec3;
const UNTURNED: Turn = [0, 0, 0, 1];
/** A way with what the object hangs in turned as in `to`, when it was measured with that turned as in `from`. */
export function turnedTo(way: Vec3, from: Turn = UNTURNED, to: Turn = UNTURNED): Vec3 {
  if (from.every((v, i) => v === to[i])) return way;
  const by = ([x, y, z]: Vec3, [a, b, c, w]: Turn): Vec3 => { const p = 2 * (b * z - c * y), q = 2 * (c * x - a * z), r = 2 * (a * y - b * x); return [x + w * p + b * r - c * q, y + w * q + c * p - a * r, z + w * r + a * q - b * p]; };
  return by(by(way, [-from[0], -from[1], -from[2], from[3]]), to);
}
const same = (a?: Thing, b?: Thing) => a === b || !!a && !!b && a.part === b.part && a.up === b.up && a.nth === b.nth;
/** What a move is about, by the name that a plan has for it. Undefined: something else than what was clicked. */
export const nameOf = (thing: Thing | undefined, { things = {} }: Place): string | undefined => thing ? Object.keys(things).find(n => same(things[n], thing)) : OBJECT;
/** How far the moves of a list have taken something for one copy, in the world as it is now. `but`: without this one. */
export function gone(steps: Step[], name: string, place: Place, but?: Step): Vec3 {
  const { things, on, copy = on?.[0] } = place, sum: Vec3 = [0, 0, 0];
  for (const s of steps) if (s !== but && !shapes(s) && applies(s, copy) && nameOf(s.thing, place) === name) for (const [i, v] of turnedTo(wayOf(s), s.thing?.frame, things?.[name]?.frame).entries()) sum[i] += v;
  return sum;
}
/** The same move as somebody would say it who looks from here, now. A player walks around between two notes, and left is
 *  another way then. `more`: this much further, in the world. */
export function seen(s: Step, { sight, things, ...place }: Place = {}, more: Vec3 = [0, 0, 0]): Step {
  const { right, away } = sight ?? { right: s.right ?? RIGHT, away: s.away ?? AWAY }, now = things?.[nameOf(s.thing, { ...place, things }) ?? ""];
  const way = (now ? turnedTo(wayOf(s), s.thing?.frame, now.frame) : wayOf(s)).map((v, i) => v + more[i]) as Vec3, { frame, ...thing } = s.thing ?? {} as Thing;
  return { ...s, right, away, values: { ...s.values, right: mm(dot(way, right)), away: mm(dot(way, away)), up: mm(way[1]) }, ...(now && (s.thing || now.frame) ? { thing: s.thing ? { ...thing, ...(now.frame ? { frame: now.frame } : {}) } : now } : {}) };
}

const FIELDS = ["add", "change", "remove", "sliders", "cannot"], EXAMPLE: Plan = { add: [{ op: "flatten", where: "top" }] };
const SLIDERS: Plan = { ...EXAMPLE, sliders: [{ step: "1", param: "amount", label: "How flat" }] };

/** Throws when this is no plan at all, or has a field that would be skipped without a word. */
function checkPlan(plan: Plan) {
  const wrong = (message: string, more: Partial<Problem> = {}) => { throw new PlanError([{ step: "plan", value: plan, message, example: EXAMPLE, ...more }]); };
  if (Array.isArray(plan)) wrong("A plan is an object, not a list. Put a list of steps into its field add.");
  if (!plan || typeof plan !== "object") wrong(`A plan is an object, not ${JSON.stringify(plan)}.`);
  if ("op" in plan) wrong("This is a single step. Put it into a plan's list add, or give it as --step on the command line.", { field: "op" });
  const unknown = Object.keys(plan).filter(k => !FIELDS.includes(k));
  if (unknown.length) wrong(`A plan has no field ${unknown.map(k => JSON.stringify(k)).join(" or ")}.`, { field: unknown[0], value: plan[unknown[0] as keyof Plan], allowed: FIELDS.join(", ") });
}

/** What a new step says about which copies it is for and how they stand. */
const placed = ({ on, within, up, ups }: Place) => ({ ...(on ? { on } : {}), ...(within ? { within } : {}), up: up ?? [0, 1, 0] as Vec3, ...(ups && Object.keys(ups).length ? { ups } : {}) });

/** The list with a step that takes parts from a file. */
export function withParts(steps: Step[], file: string, place: Place): Step[] {
  let n = 1;
  while (steps.some(s => s.id === "replace" + n)) n++;
  return [...steps, { id: "replace" + n, op: "replace", file, values: {}, ...placed({ ...place, ups: undefined }), seed: 1 }];
}

/** The list after a plan. Throws a PlanError, and leaves the list alone, when any part of the plan is wrong. */
export function applyPlan(steps: Step[], plan: Plan, parts: string[], place: Place = {}): Step[] {
  checkPlan(plan);
  const problems: Problem[] = [], next = steps.map(s => ({ ...s, values: { ...s.values } }));
  const { on } = place, stepsOf = (c?: string) => steps.filter(s => applies(s, c)).map(s => s.id).join(", ") || "none";
  const theirs = steps.filter(s => !on || on.every(c => applies(s, c))), tunable = theirs.filter(s => !OPERATIONS[s.op].file);
  const known = theirs.map(s => s.id).join(", ") || (steps.length && on ? on.map(c => `${c} has ${stepsOf(c)}`).join("; ") : "none: the object has no edits yet");
  // What a change of a step looks like, and a plan that has such a field.
  const changeOf = (s: Step) => { const [name, p] = Object.entries(OPERATIONS[s.op].params)[0] ?? []; return { step: s.id, ...(name ? { [name]: s.values[name] ?? p!.default } : { where: s.where }) }; };
  const planWith = (field: string): Plan => theirs[0] && field === "remove" ? { remove: [theirs[0].id] } : field === "change" && tunable[0] ? { change: [changeOf(tunable[0])] } : EXAMPLE;
  const ids = new Set(steps.map(s => s.id));
  for (const name of ["add", "change", "remove", "sliders"] as const) {
    if (plan[name] !== undefined && !Array.isArray(plan[name])) problems.push({ step: "plan", field: name, value: plan[name], message: `${name} has to be a list.`,
      example: name === "sliders" ? SLIDERS : planWith(name) });
  }
  if (problems.length) throw new PlanError(problems);
  const fresh = (op: string) => { let n = 1; while (ids.has(op + n)) n++; ids.add(op + n); return { id: op + n, n }; };
  // "Only this one" can touch a step that all copies share. This copy then gets a step of its own.
  const mine = (id: string, field: string, verb: string, example: unknown) => {
    const i = next.findIndex(s => s.id === id), without = i < 0 ? [] : on?.filter(c => !applies(next[i], c)) ?? [];
    if (i >= 0 && !without.length) return i;
    problems.push({ step: String(id), field, value: id, message: `There is no step ${JSON.stringify(id)} ${without.length ? `on ${without.join(" and ")} ` : ""}to ${verb}.`,
      allowed: without.length && on!.length > 1 ? on!.map(c => `${c} has ${stepsOf(c)}`).join("; ") + ". Name one copy at a time" : known, example });
    return -1;
  };
  // Where a place is, is only known when all other moves of the plan are.
  const aims: { s: Step; way: Vec3; name: string }[] = [];
  const aim = (label: string, s: Step, to: string, name: string | undefined) => {
    const way = place.spots![to][name!];
    if (way) aims.push({ s, way, name: name! });
    else problems.push({ step: label, field: "to", value: to, message: name ? `Nobody has measured the way to ${to} for ${name}. Ask for the place again.` : `${label} is about something else than what was clicked, and ${to} says nothing about that. Add a move instead.`, example: { add: [{ op: "move", to }] } });
  };
  const shared = (s: Step) => !!on && (!s.on || s.on.some(c => !on.includes(c)));
  const leave = (s: Step) => { if (s.on) s.on = s.on.filter(c => !on!.includes(c)); else s.except = [...s.except ?? [], ...on!]; };
  for (const id of plan.remove ?? []) {
    const i = mine(id, "remove", "remove", planWith("remove"));
    if (i < 0) continue;
    if (shared(next[i])) leave(next[i]);
    else next.splice(i, 1);
  }
  for (const [i, change] of (plan.change ?? []).entries()) {
    if (!change || typeof change !== "object") { problems.push({ step: `change ${i + 1}`, field: "change", value: change, message: "A change has to be an object.", example: tunable[0] ? changeOf(tunable[0]) : EXAMPLE }); continue; }
    const { step: id, ...fields } = change;
    let s: Step | undefined = next[mine(id, "step", "change", tunable[0] ? changeOf(tunable.find(t => t.op === String(id).replace(/\d+$/, "")) ?? tunable[0]) : EXAMPLE)];
    if (!s) continue;
    if (OPERATIONS[s.op].file) { problems.push({ step: id, field: "step", value: id, message: `${id} has its parts from a file and nothing to change. It stays as it is. Add a step instead, which works on those parts.`, example: { add: [{ op: "scale", height: 0.8 }] } }); continue; }
    // Numbers beside a place go on from there.
    const { scene } = OPERATIONS[s.op], from = scene ? seen(s, place) : s;
    const written = { op: s.op, part: s.part, where: s.where, above: s.above, below: s.below, ...from.values, ...(fields.to ? { right: 0, away: 0, up: 0 } : {}), ...fields };
    const found: Problem[] = [], checked = checkStep(id, written, s.part && fields.part === undefined ? [...parts, s.part] : parts, !!(place.at ?? s.at), found, place);
    if (!checked) {
      // The step put right, but only what the change is about.
      const keep = new Set([...Object.keys(fields), ...found.map(f => f.field!)]);
      const right = Object.fromEntries(Object.entries(found[0].example as WrittenStep).filter(([k]) => k !== "op" && keep.has(k)));
      problems.push(...found.map(f => ({ ...f, example: Object.keys(right).length ? { step: id, ...right } : changeOf(s!) })));
      continue;
    }
    const thing = scene && checked.what ? place.things?.[checked.what] : from.thing;
    if (!checked.to && same(thing, s.thing) && TARGET.every(k => checked.target[k as keyof Target] === s![k as keyof Target]) && Object.entries(checked.values).every(([k, v]) => from.values[k] === v)) continue;
    if (shared(s)) {
      const { except, ...rest } = s, own: Step = { ...rest, id: fresh(s.op).id, on: on!, values: { ...s.values } };
      leave(s);
      next.splice(next.indexOf(s) + 1, 0, own);
      s = own;
    }
    for (const key of TARGET) delete s[key as keyof Target];
    Object.assign(s, checked.target);
    // A new colour goes in as the game shows colours now. Its author may have changed that since the step was made.
    if (place.plain !== undefined && ["color", "with"].some(k => checked.values[k] !== s!.values[k])) if (place.plain) s.plain = true; else delete s.plain;
    s.values = checked.values;
    if (scene) Object.assign(s, { right: from.right, away: from.away }, thing && { thing });
    if (checked.to) aim(id, s, checked.to, checked.what ?? nameOf(s.thing, place));
    if (checked.target.where === "click" && !s.at) Object.assign(s, { at: place.at, facing: place.facing });
  }
  for (const [i, written] of (plan.add ?? []).entries()) {
    const label = `step ${i + 1} (${written?.op ?? "no op"})`;
    if (!written || typeof written !== "object") { problems.push({ step: label, value: written, message: "A step has to be an object.", example: EXAMPLE.add![0] }); continue; }
    const checked = checkStep(label, written, parts, !!place.at, problems, place);
    if (!checked) continue;
    const { id, n } = fresh(written.op), { target, values } = checked, thing = place.things?.[checked.what ?? OBJECT];
    if (OPERATIONS[written.op].scene) {
      const s: Step = { id, op: written.op, ...target, values, ...placed({ on: place.on ?? (place.copy && !place.all ? [place.copy] : undefined) }), ...(thing ? { thing } : {}), ...place.sight, seed: 1 };
      next.push(s);
      if (checked.to) aim(label, s, checked.to, checked.what ?? OBJECT);
      continue;
    }
    next.push({ id, op: written.op, ...target, values, ...placed(place), ...(place.plain ?? plainIn(steps) ? { plain: true as const } : {}), seed: ((place.seed ?? 1) + n * 101) & 0xffff,
      ...(target.where === "click" ? { at: place.at, facing: place.facing } : {}),
      ...(written.op === "lean" ? { right: place.right ?? [1, 0, 0], away: place.away ?? [0, 0, -1] } : {}) });
  }
  for (const [i, s] of (plan.sliders ?? []).entries()) {
    const wrong = !s || typeof s !== "object" ? "A slider has to be an object." : s.label !== undefined && typeof s.label !== "string" ? `label is ${JSON.stringify(s.label)}, which is no text.` : undefined;
    if (wrong) problems.push({ step: `slider ${i + 1}`, field: "sliders", value: s, message: wrong, example: SLIDERS });
  }
  if (problems.length) throw new PlanError(problems);
  for (const { s, way, name } of aims) { const others = gone(next, name, place, s); Object.assign(s, seen(s, place, way.map((v, i) => v - others[i]) as Vec3)); }
  return next;
}

/** The sliders a plan asked for, limited to numbers that exist, filled up with the values people adjust most.
 *  `unknown` gets a line for every one that is not there. */
export function slidersFor(steps: Step[], before: Step[], plan: Plan, unknown: string[] = []): Slider[] {
  const old = new Map(before.map(s => [s.id, s])), added = steps.slice(steps.length - (plan.add?.length ?? 0));
  // Changing one copy leaves the old step on the others and puts its replacement immediately after it.
  const split = new Map<string, Step>();
  const fresh = steps.filter((s, i) => {
    const was = old.get(s.id);
    if (!was) return true;
    if (JSON.stringify([was.on, was.except]) !== JSON.stringify([s.on, s.except])) {
      const own = steps[i + 1];
      if (own && !old.has(own.id) && !added.includes(own)) split.set(s.id, own);
      return false;
    }
    return JSON.stringify(was) !== JSON.stringify(s);
  });
  const out: Slider[] = [];
  const add = (s: Step | undefined, param: string | undefined, label?: string) => {
    const p = s && param ? OPERATIONS[s.op].params[param] : undefined;
    if (!s || !param || p?.kind !== "number" || out.length >= 5) return;
    if (!out.some(o => o.step === s.id && o.param === param)) out.push({ step: s.id, param, label: label?.slice(0, 40) || sliderName(s, param), ...(p.near ? { mid: s.values[param] as number } : {}) });
  };
  for (const s of plan.sliders ?? []) {
    const step = split.get(s.step!) ?? fresh.find(f => f.id === s.step) ?? fresh.find(f => f.op === s.step) ?? added[Number(s.step) - 1];
    if (OPERATIONS[step?.op]?.params[s.param!]?.kind !== "number") unknown.push(`There is no number ${JSON.stringify(s.param)} in a new or changed step ${JSON.stringify(s.step)}, so it gets no slider.`);
    add(step, s.param, s.label);
  }
  // First the main amount of every new step, then the others while there are few.
  if (out.length < 2) for (const round of [0, 1]) for (const s of fresh) {
    const names = Object.keys(OPERATIONS[s.op].params).filter(n => OPERATIONS[s.op].params[n].kind === "number");
    const main = names.filter(n => s.values[n] !== (OPERATIONS[s.op].params[n] as { default: number }).default);
    add(s, [...main, ...names.filter(n => !main.includes(n))][round]);
  }
  return out;
}
const sliderName = (s: Step, param: string) => {
  const p = OPERATIONS[s.op].params[param];
  if (p.kind === "number" && p.called) return p.called;
  const thing = s.op === "cover" ? String(s.values.with) : s.op;
  return (s.part ? s.part + ": " : "") + thing + " " + param;
};

/** `recoat`: the same edit of a model that differs from the source in its colours only, for a fraction of the work. */
export interface Result { model: Model; warnings: { step: string; message: string }[]; recoat(other: Model): Model }

/** Runs the steps that concern one copy. The same steps and source give the same mesh in the game and in the CLI. */
export function evaluate(source: Model, steps: Step[], copy?: string, cache?: StepCache): Result {
  const warnings: Result["warnings"] = [];
  const mine = steps.filter(s => shapes(s) && applies(s, copy));
  if (!mine.length) return { model: source, warnings, recoat: other => other };
  let start = 0, body: Body | undefined;
  const keys: string[] = [];
  for (const s of mine) keys.push((keys.at(-1) ?? "") + JSON.stringify([s.op, fileOf(s), s.part, s.within, s.where, s.above, s.below, s.values, s.seed, upFor(s, copy), s.at, s.facing, s.right, s.away, s.plain]));
  if (cache) for (let i = keys.length; i > 0 && !body; i--) if (cache.key === keys[i - 1]) { body = cache.body!.clone(); start = i; }
  body ??= new Body(source);
  for (let i = start; i < mine.length; i++) {
    const s = mine[i];
    // The state before the last step is what a slider on it starts from every time.
    if (cache && i === mine.length - 1 && i > start) { cache.key = keys[i - 1]; cache.body = body.clone(); }
    body.orient(upFor(s, copy));
    body.within = s.within;
    // The file may have been exported again since the step was made.
    if (!body.limbsOf(s.part).length) {
      const why = !s.part ? "the parts this step was made for are not in the file any more" : source.parts.some(p => p.name === s.part) ? `${s.part} is no part of the clicked object` : `the file has no part ${s.part} any more`;
      warnings.push({ step: s.id, message: why + ", so this step changed nothing" });
      continue;
    }
    if (s.file && !hasParts(s.file)) { warnings.push({ step: s.id, message: `the file edits/parts/${s.file}.glb with its parts is not there any more, or was changed, so this step changed nothing` }); continue; }
    // At zero even refining a coarse shape would change it.
    if (s.values.amount === 0) continue;
    const join = OPERATIONS[s.op].form && body.release(body.limbsOf(s.part));
    OPERATIONS[s.op].run({
      body, target: s, seed: s.seed, file: s.file, at: s.at, facing: s.facing, right: s.right ?? [1, 0, 0], away: s.away ?? [0, 0, -1],
      n: name => s.values[name] as number, s: name => String(s.values[name]), hue: s.plain ? hexToPlain : hexToLinear,
      warn: message => warnings.push({ step: s.id, message }),
    });
    if (join) join();
  }
  const model = body.finish(source);
  return { model, warnings, recoat: body.recoat(source, model) };
}
export interface StepCache { key?: string; body?: Body }

/** A file that comes later than the list changes what the step does. */
const fileOf = ({ file }: Step) => file && !hasParts(file) ? file + " is not here" : file;
const upFor = (s: Step, copy?: string) => (copy !== undefined && s.ups?.[copy]) || s.up;

/** Names the version of a copy: copies with the same name have the same mesh. */
export function variant(steps: Step[], copy?: string): string {
  return JSON.stringify(steps.filter(s => shapes(s) && applies(s, copy)).map(s => [s.id, s.op, fileOf(s), s.values, s.part, s.within, s.where, s.above, s.below, s.at, upFor(s, copy), s.facing, s.right, s.away, s.seed, s.plain]));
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
    && a.rest.length === b.rest.length && a.rest.every((r, i) => same(r.array, b.rest[i].array)) && a.targets.every((t, i) => Object.keys(t).every(k => same(t[k], b.targets[i][k])));
  const count = (m: Model) => ({ vertices: m.parts.reduce((n, p) => n + p.position.length / 3, 0), triangles: m.parts.reduce((n, p) => n + p.index.length / 3, 0) });
  return {
    size: { before: size(before), after: size(after) }, ...count(after), verticesBefore: count(before).vertices,
    partsChanged: [...new Set(after.parts.filter((p, i) => !alike(p, before.parts[i])).map(p => p.name))],
  };
}
