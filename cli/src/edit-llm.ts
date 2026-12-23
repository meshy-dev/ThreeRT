// Notes to plans with one model call. The operations come from the catalogue, the object from edit-describe.ts, and
// the answer goes through the same validator as a plan from the command line. A refused plan gets one repair.
import { Claude, type Model, type Setup, type Talk } from "./edit-claude.ts";
import { describe } from "./edit-describe.ts";
import { OPERATIONS, type Param } from "./edit-ops.ts";
import { applyPlan, evaluate, PlanError, type Plan, type Step } from "./edit-plan.ts";
import type { Answer, NoteWriter } from "./edit-play.ts";

export interface Style {
  model: string; effort: string;
  /** How much the catalogue says: names and ranges only, with explanations, or with the words players use too. */
  wording: "short" | "plain" | "full";
  /** Operations to offer. Absent: all. */
  ops?: string[];
  /** The object's description: every part's place and look, or without the places. */
  object: "full" | "brief" | "names";
  /** How a step is written: all values side by side, one form per operation, or a list of name-value pairs. */
  format: "flat" | "strict" | "pairs";
  /** Show worked examples. */
  examples: boolean;
  /** Who picks the sliders: the model, or code that goes by the operations. */
  sliders: "model" | "code";
  /** Ask this many at once. The first plan that passes the validator is taken. */
  race: number;
  /** Have every process answer an example before it gets a note. */
  primed: boolean;
}
export const DEFAULT: Style = { model: "claude-opus-5-6", effort: "low", wording: "full", object: "full", format: "flat", examples: true, sliders: "model", race: 1, primed: false };

const range = (p: Param) => p.kind === "number" ? `${p.min}..${p.max}, normally ${p.default}` : p.kind === "choice" ? p.choices.join(" | ") : "#rrggbb";

function operationText([op, o]: [string, (typeof OPERATIONS)[string]], wording: Style["wording"]) {
  const head = `${op}${o.where.length > 1 ? ` (where: ${o.where.join(" | ")})` : ""}`;
  const values = Object.entries(o.params);
  if (wording === "short") return `- ${head}: ${values.map(([k, p]) => `${k} ${range(p)}`).join("; ")}`;
  return [`- ${head}: ${o.doc}${wording === "full" ? ` Players say: ${o.says}.` : ""}`,
    ...values.map(([k, p]) => `    ${k}: ${p.doc}. ${range(p)}${p.kind === "number" ? ` (${p.unit})` : ""}`)].join("\n");
}

const EXAMPLES: [string, Plan][] = [
  ["I want an icy helipad up there", { add: [{ op: "flatten", where: "top", amount: 1, depth: 0.4 }, { op: "cover", with: "ice", where: "top", amount: 0.9, patchy: 0.2 }],
    sliders: [{ step: "1", param: "depth", label: "How flat" }, { step: "2", param: "amount", label: "Ice" }] }],
  ["not that rusty (when step cover1 is there with rust and amount 0.75)", { change: [{ step: "cover1", amount: 0.4 }], sliders: [{ step: "cover1", param: "amount", label: "Rust" }] }],
  ["it should hum and be turquoise", { add: [{ op: "recolor", color: "#2fb5a8" }], cannot: "I can't add a sound, only change how it looks.", sliders: [{ step: "1", param: "amount", label: "Turquoise" }] }],
];

export function systemPrompt(style: Style): string {
  const ops = Object.entries(OPERATIONS).filter(([k]) => !style.ops || style.ops.includes(k));
  const bare = ({ sliders, ...p }: Plan): Plan => style.sliders === "model" ? { ...p, sliders } : p;
  const write = (full: Plan, p = bare(full)) => style.format === "pairs" ? { ...p, add: p.add?.map(toPairs), change: p.change?.map(({ step, ...v }) => ({ step, values: pairs(v) })) } : p;
  return `A player has paused a game, clicked an object and written a note about it. Turn the note into operations on that object's 3D model. The player sees the result at once and can fine-tune it, so give the most likely reading; never ask back.

Operations:
${ops.map(o => operationText(o, style.wording)).join("\n")}

Every operation can also take "part" (one part's exact name; leave it out for the whole object). All but ${ops.filter(([, o]) => o.whole).map(([k]) => k).join(" and ") || "none"} can take "above" and "below" (heights from 0 at the bottom to 1 at the top, of that part or object) to limit it to a band, also in the middle of a part.
"top", "sides" and "bottom" are as the player sees the object now. "click" is the spot the player clicked: use it for "here", "this spot", "this bit".

How to answer:
- add: new operations, in the order to run them. Use as few as do the job, and change nothing the note does not ask for.
- change: new values for an operation that is already in "Edits so far", named by its step. For "less", "more", "a bit too ..." about an earlier edit, change that step; do not add a second one on top.
- remove: steps to take away, when the player wants something back as it was.
- Choose values that make a clearly visible difference. "a bit" is small, "way more" or "much" is large.
- Words about a part ("the roof", "its hat", "the light") mean the listed part that fits best.
- cannot: only when the note asks for something these operations can't do: how the game behaves, movement, sound, animation, text, new objects or new parts, or replacing it by something else. Say so in one short sentence to the player. Do the rest of the note, and if nothing is left, send no operations at all. Never put a look-alike in its place.
${style.sliders === "model" ? `- sliders: 2 to 5 numbers of the operations you added or changed that the player will most likely want to adjust. step is the step's name, or "1" for the first operation in add. label is two or three plain words. Write this field last.
` : ""}${style.examples ? "\nExamples:\n" + EXAMPLES.map(([note, plan]) => `${note}\n${JSON.stringify(write(plan))}`).join("\n") + "\n" : ""}`;
}

const pairs = (v: Record<string, unknown>) => Object.entries(v).map(([name, value]) => ({ name, value }));
const toPairs = ({ op, part, where, above, below, ...values }: Record<string, unknown>) => ({ op, ...(part ? { part } : {}), ...(where ? { where } : {}), ...(above !== undefined ? { above } : {}), ...(below !== undefined ? { below } : {}), values: pairs(values) });

export function answerSchema(style: Style): object {
  const ops = Object.entries(OPERATIONS).filter(([k]) => !style.ops || style.ops.includes(k));
  const type = (p: Param) => p.kind === "number" ? { type: "number" } : p.kind === "choice" ? { type: "string", enum: p.choices } : { type: "string" };
  const target = { part: { type: "string" }, above: { type: "number" }, below: { type: "number" } }, wheres = [...new Set(ops.flatMap(([, o]) => o.where))];
  const all = Object.assign({}, ...ops.map(([, o]) => Object.fromEntries(Object.entries(o.params).map(([k, p]) => [k, type(p)])))) as Record<string, object>;
  const values = { type: "array", items: { type: "object", properties: { name: { type: "string", enum: Object.keys(all) }, value: { type: ["number", "string"] } }, required: ["name", "value"], additionalProperties: false } };
  const object = (properties: object, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
  const add = style.format === "strict"
    ? { anyOf: ops.map(([k, o]) => object({ op: { type: "string", enum: [k] }, ...target, ...(o.where.length > 1 ? { where: { type: "string", enum: o.where } } : {}), ...Object.fromEntries(Object.entries(o.params).map(([n, p]) => [n, type(p)])) }, ["op"])) }
    : object({ op: { type: "string", enum: ops.map(([k]) => k) }, ...target, where: { type: "string", enum: wheres }, ...(style.format === "pairs" ? { values } : all) }, ["op"]);
  const change = object({ step: { type: "string" }, ...target, where: { type: "string", enum: wheres }, ...(style.format === "pairs" ? { values } : all) }, ["step"]);
  return object({
    add: { type: "array", items: add }, change: { type: "array", items: change }, remove: { type: "array", items: { type: "string" } },
    cannot: { type: "string" },
    ...(style.sliders === "model" ? { sliders: { type: "array", items: object({ step: { type: "string" }, param: { type: "string" }, label: { type: "string" } }, ["step", "param", "label"]) } } : {}),
  }, []);
}

/** The model's answer as a plan, whatever format it was asked for. */
export function readAnswer(value: unknown): Plan {
  const v = value as { add?: Record<string, unknown>[]; change?: Record<string, unknown>[]; remove?: string[]; sliders?: Plan["sliders"]; cannot?: string };
  const open = ({ values, ...rest }: Record<string, unknown>) => ({ ...rest, ...(Array.isArray(values) ? Object.fromEntries(values.map((p: { name: string; value: unknown }) => [p.name, p.value])) : {}) });
  return {
    ...(v.add?.length ? { add: v.add.map(open) as Plan["add"] } : {}), ...(v.change?.length ? { change: v.change.map(open) as Plan["change"] } : {}),
    ...(v.remove?.length ? { remove: v.remove } : {}), ...(v.sliders?.length ? { sliders: v.sliders } : {}), ...(v.cannot?.trim() ? { cannot: v.cannot.trim() } : {}),
  };
}

const PRIMER = `Object: bench, 1.6 m × 0.8 m × 0.5 m (width × height × depth)
Parts, from bottom to top:
- Legs: 0% to 52% of the height, dark grey #3b3d40, satin (shine 0.5), metal
- Seat: 52% to 100% of the height, brown #7a5230, matte (shine 0.2), not metal
Clicked: Seat, on a surface facing up, 55% of the way up
Edits so far: none
Note: paint the seat red`;
export const setupOf = (style: Style): Setup => ({ model: style.model, effort: style.effort, system: systemPrompt(style), schema: answerSchema(style), ...(style.primed ? { primer: PRIMER } : {}) });

const repairText = (e: Error) => `That plan was refused and nothing was changed:\n${e.message}\nSend the whole plan again with this put right.`;

/** What a plan did, in a few words for the panel. */
export function summary(before: Step[], after: Step[]): string {
  const word = (s: Step) => s.op === "cover" ? String(s.values.with) : s.op === "recolor" ? "new colour" : s.op === "shade" ? "shade" : s.op;
  const old = new Map(before.map(s => [s.id, JSON.stringify(s.values)])), now = new Set(after.map(s => s.id));
  const parts = [["Added", after.filter(s => !old.has(s.id))], ["Changed", after.filter(s => old.has(s.id) && old.get(s.id) !== JSON.stringify(s.values))], ["Removed", before.filter(s => !now.has(s.id))]] as const;
  return parts.filter(([, list]) => list.length).map(([verb, list]) => `${verb} ${[...new Set(list.map(word))].join(", ")}.`).join(" ");
}

export function noteWriter(opts: { model?: string; effort?: string; style?: Partial<Style>; use?: Model } = {}): NoteWriter {
  const style: Style = { ...DEFAULT, ...opts.style, ...(opts.model ? { model: opts.model } : {}), ...(opts.effort ? { effort: opts.effort } : {}) };
  const model = opts.use ?? new Claude(setupOf(style), 2 * style.race);
  model.warm?.();
  return {
    prepare: () => model.warm?.(),
    async plan({ store, key, note, place, clicked, picture }, on, early): Promise<Answer> {
      const from = performance.now(), { steps } = store.get(key), { model: source } = store.source(key);
      const text = describe({ name: clicked?.copy.split("#")[0] ?? key.replace(/^.*\//, "").replace(/\.glb$/i, ""), source, steps, place, clicked, brief: style.object !== "full" });
      on?.("described");
      const described = performance.now(), names = [...new Set(source.parts.map(p => p.name))];
      const check = (plan: Plan) => { evaluate(source, applyPlan(steps, plan, names, place), place.on?.[0]); };
      const question = `${text}\nNote: ${note}`, content = picture ? [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(picture).toString("base64") } }, { type: "text", text: question }] : question;
      const talks = Array.from({ length: style.race }, () => model.open());
      let winner: Talk | undefined;
      const wins = (t: Talk) => { if (!winner) { winner = t; for (const o of talks) if (o !== t) o.close(); } return winner === t; };
      const refusals: { talk: Talk; error: Error }[] = [];
      try {
        let first = 0;
        const tries = talks.map(async talk => {
          const reply = await talk.ask(content, early && (value => {
            // The operations are there well before the sliders are. A first answer that is wrong waits for its repair.
            const plan = readAnswer(value);
            if (!plan.add && !plan.change && !plan.remove) return;
            try { check(plan); } catch { return; }
            if (wins(talk)) early(plan, summary(steps, applyPlan(steps, plan, names, place)));
          })), plan = readAnswer(reply.value);
          first ||= performance.now();
          try { check(plan); } catch (error) { refusals.push({ talk, error: error as Error }); throw error; }
          if (!wins(talk)) throw new Error("Another answer was first.");
          return { reply, plan };
        });
        let refused: string | undefined;
        const { reply, plan } = await Promise.any(tries).catch(async (all: AggregateError) => {
          const [r] = refusals;
          if (!r) throw all.errors[0];
          refused = r.error.message;
          const reply = await r.talk.ask(repairText(r.error)), plan = readAnswer(reply.value);
          try { check(plan); } catch (again) {
            throw new Error(`The model's plan does not work, even after a second try. ${again instanceof PlanError ? again.problems[0].message : (again as Error).message} Try other words.`);
          }
          return { reply, plan };
        });
        if (!plan.add && !plan.change && !plan.remove && !plan.cannot) throw new Error("The model found nothing to change. Try other words.");
        return { plan, said: summary(steps, applyPlan(steps, plan, names, place)) || undefined, check, repaired: refused !== undefined, refused, reply, ms: { describe: described - from, first: first - described, total: performance.now() - from } };
      } finally { for (const t of talks) t.close(); }
    },
    close: () => model.close(),
  };
}
