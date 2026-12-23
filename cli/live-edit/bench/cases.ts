// The test notes as things to run: each with its object in the state the note finds it in, and where the click went
// (recorded in the running game by places.ts).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPlan, evaluate, type Place, type Plan, type Step } from "../../src/edit-plan.ts";
import { Store } from "../../src/edit-store.ts";
import type { Model } from "../../src/edit-model.ts";
import type { Clicked } from "../messages.ts";
import { Comparison, type Check, type Verdict } from "./measure.ts";

export const HERE = import.meta.dirname, SAMPLE = join(HERE, "../sample/rock-yard"), OUT = join(HERE, "../../../out/bench");
export interface Note { id: string; object: string; copy?: string; given?: string; click: "top" | "side" | "bottom"; note: string; kind: string; right: string; check: Check[] }
interface Pick { key: string; copy: string; place: Place; clicked: Clicked; /** The click itself, for the driver's `probe`. */ ray: object }
export interface Case { note: Note; store: Store; key: string; place: Place; clicked: Clicked; /** The object as the note finds it. */ before?: Model }

/** Edits that a follow-up note finds on the object. */
export const GIVEN: Record<string, Plan> = {
  "rock-moss": { add: [{ op: "cover", with: "moss", where: "top", amount: 0.8, patchy: 0.4 }] },
  "rock-flat": { add: [{ op: "flatten", where: "top", amount: 1, depth: 0.45 }] },
  "rock-tall-dark": { add: [{ op: "scale", height: 1.6 }, { op: "shade", lightness: -0.35 }] },
};

export const readNotes = (set: string): Note[] => JSON.parse(readFileSync(join(HERE, "../notes", set + ".json"), "utf8"));
const places: Record<string, Pick> = JSON.parse(readFileSync(join(HERE, "../notes/places.json"), "utf8"));

const stores = new Map<string, Store>(), made: string[] = [];
process.on("exit", () => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
/** A project with the sample's assets, and one earlier edit when the note speaks of one. */
export function project(given = "", at = ""): Store {
  if (at) mkdirSync(at, { recursive: true });
  else made.push(at = mkdtempSync(join(tmpdir(), "yard-")));
  cpSync(join(SAMPLE, "assets"), join(at, "assets"), { recursive: true });
  const store = new Store(at);
  for (const [side, p] of Object.entries(places)) if (side.endsWith("/side")) {
    const all = Object.entries(places).filter(([s, q]) => s.endsWith("/side") && q.key === p.key).map(([, q]) => ({ id: q.copy, up: q.place.up! }));
    store.noteCopies(p.key, p.key.replace(/^.*\/|\.glb$/g, ""), all);
  }
  if (given) { const p = places["rock-a/side"]; store.apply(p.key, GIVEN[given], { ...p.place, on: undefined }, "note"); }
  return store;
}

export function pickOf(note: Note): Pick {
  const names = note.copy ? [note.copy] : ["", "-a", "-b", "-c"].map(s => note.object + s);
  const found = names.map(n => places[`${n}/${note.click}`]).find(Boolean);
  if (!found) throw new Error(`${note.id}: nobody has clicked the ${note.click} of ${note.object}. Run places.ts.`);
  return found;
}

export function caseOf(note: Note): Case {
  const given = note.given ?? "", store = stores.get(given) ?? project(given);
  stores.set(given, store);
  const { key, place, clicked, copy } = pickOf(note);
  return { note, store, key, clicked, place: { ...place, on: [copy] } };
}

/** What a person would let pass on a note although it does not speak of it: a property, or a part. */
const FREE: Record<string, string[]> = { t07: ["shine"], h24: ["shine"], t22: ["Cap"], t24: ["shape", "width"] };

/** `own`: whether the note's own checks hold, without the rule on side effects. `remark`: the edit is right, and the
 *  reply still says that something could not be done. */
export interface Judged extends Verdict { own: boolean; remark?: string }

/** Runs a plan and holds the result against the note's checks. `list` is the finished list of steps, when that is known. */
export function judge(c: Case, plan: Plan | undefined, list?: Step[]): Judged {
  if (!plan) return { ok: false, own: false, text: "no plan" };
  const { model } = c.store.source(c.key), steps = c.store.get(c.key).steps, copy = c.clicked.copy;
  const before = (c.before ??= evaluate(model, steps, copy).model);
  let after = before;
  try { after = evaluate(model, list ?? applyPlan(steps, plan, [...new Set(model.parts.map(p => p.name))], c.place), copy).model; } catch (e) { return { ok: false, own: false, text: "the plan is refused: " + (e as Error).message.split("\n")[0] }; }
  return compare(c, before, after, plan.cannot);
}

export function compare(c: Case, before: Parameters<typeof evaluate>[0], after: Parameters<typeof evaluate>[0], cannot?: string): Judged {
  const { check, kind, note, right, id } = c.note, seen = new Comparison(before, after, c.place.up ?? [0, 1, 0], c.place.at, c.clicked.part);
  const mine = check.map(k => seen.check(k, cannot)), more = seen.spared(check, kind, note, right, FREE[id]), all = [...mine, ...more], ok = all.every(v => v.ok);
  return {
    ok, own: mine.every(v => v.ok), text: all.filter(v => !v.ok).map(v => v.text).join("; ") || all.map(v => v.text).join("; "),
    ...(ok && cannot && !check.some(k => k.refuse || k.partial) ? { remark: cannot } : {}),
  };
}
