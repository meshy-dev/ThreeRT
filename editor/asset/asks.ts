// What a note's model can hand back to the player in the middle of an edit: pointing at a place, at another object, or
// saying which of a few things is meant. The player has the whole game for it, looks around or plays on, and answers.
// Then the model goes on with the same edit. However often the two take turns, it stays one note, one version, one undo.
//
// A new kind of question is an entry here, facts for the model in tell(), and what a click on the game means for it
// (editor/game/answer.ts).
import type { Vec3 } from "./model.ts";
import { gone, nameOf, turnedTo, type Place, type Step } from "./plan.ts";
import type { Clicked } from "../game/messages.ts";

/** A question of the model's. `for`: its kind. `say`: what the player reads. */
export interface Ask { for: string; say: string; options?: string[] }
/** Which way and how far, from where the object stands now, as the player saw it at the note. */
interface Way { right: number; away: number; up: number }
/** A place the player has pointed at. `on`: what is there. `facing`: which way its surface looks. `keeps`: how high over the
 *  ground the object stays, or how deep in it (below 0), as it is now. */
export interface Spot { on: string; facing: "up" | "down" | "side"; from: Way; keeps?: number; /** How far each of the things that can move has to go, in the world. */ moves: Record<string, Vec3> }
/** Another object. `beside`: how far each of the things that can move has to go to stand at each of its sides. */
export interface Other { name: string; size: Vec3; from: Way; color?: string; shine?: number; metal?: number; glow?: string; textured?: boolean; beside: Record<string, Record<string, Vec3>> }
/** A part of the object itself, and the spot on it, in the asset's own space. `things` and `told`: what can move as one from
 *  there up, for a plan and in words. */
export interface Bit { name: string; at: Vec3; facing: Vec3; side: Clicked["facing"]; height: number; things?: Place["things"]; told?: Clicked["things"] }
/** The player's answer. `words`: they have written something instead of what was asked for. */
export interface Reply { spot?: Spot; object?: Other; part?: Bit; choice?: string; words?: string }
/** `steps`: the asset's list when the player answered. The ways that they pointed out start from there. */
export interface Round { ask: Ask; reply: Reply; steps?: Step[] }

export const ASKS: Record<string, { doc: string; /** What an example looks like. */ say: string; /** A click on the game answers it. */ click?: boolean; options?: boolean }> = {
  place: { doc: "a spot in the scene, for a note such as “put it over there”. The player goes there and clicks it. You get its name, for a move's to", say: "Click the spot where the lamp should stand.", click: true },
  object: { doc: "another object, for a note such as “the same colour as that one” or “next to the other one”. The player clicks it. You get its name, size, colour and look, and places at its sides, for a move's to", say: "Click the crate whose colour it should have.", click: true },
  part: { doc: "which part or spot of this object is meant, when it has several that the note could mean and their names don't tell. The player clicks it. You get its name, and where \"click\" is that spot from then on", say: "Click the horn that you mean.", click: true },
  choice: { doc: "one of two to four options, when the note can mean things that differ a lot and a wrong guess would annoy. options has them, in the player's words", say: "Only the lid, or the whole chest?", options: true },
};
/** After so many questions about one note the model has to do with what it knows. */
export const ROUNDS = 6;

/** Throws when this is no question that the player can be asked. */
export function checkAsk(ask: Ask) {
  const kind = Object.hasOwn(ASKS, ask.for) ? ASKS[ask.for] : undefined;
  if (!kind) throw new Error(`There is no question for ${JSON.stringify(ask.for)}. for is one of ${Object.keys(ASKS).join(", ")}.`);
  if (typeof ask.say !== "string" || !ask.say.trim()) throw new Error("A question needs say: one short sentence for the player.");
  const n = ask.options?.length ?? 0;
  if (kind.options && !(n >= 2 && n <= 4)) throw new Error(`A question for ${ask.for} needs two to four options, not ${n}.`);
}

/** What the note is about after the answers so far. A new click on the object itself takes the place of the one that the
 *  note came with, and each place that was pointed out has a name, with the way there for each thing that can move. */
export function placeAfter(place: Place, rounds: Round[]): Place {
  const bit = newClick(rounds), out: Place = { ...place, ...(bit ? { at: bit.at, facing: bit.facing, ...(bit.things ? { things: bit.things } : {}) } : {}) }, spots: NonNullable<Place["spots"]> = {};
  let { things } = place;
  for (const { reply, spot, object, steps = [] } of named(rounds)) {
    things = reply.part?.things ?? things;
    // Measured from where the moves of that time had taken it. What has another name since is another thing.
    const add = (name: string, moves: Record<string, Vec3>) => { spots[name] = Object.fromEntries(Object.entries(moves).filter(([n]) => nameOf(things?.[n], out) === n).map(([n, way]) => { const before = gone(steps, n, { ...out, things }); return [n, turnedTo(way.map((v, i) => v + before[i]) as Vec3, things?.[n]?.frame, out.things?.[n]?.frame)]; })); };
    if (spot) add(spot, reply.spot!.moves);
    if (object) for (const side of Object.keys(reply.object!.beside)) add(`${object} ${side}`, reply.object!.beside[side]);
  }
  return { ...out, spots };
}
export function newClick(rounds: Round[]): Bit | undefined { return rounds.findLast(r => r.reply.part)?.reply.part; }
/** The rounds with the names of what was pointed at: spot1, spot2, object1 … */
function named(rounds: Round[]) {
  let spots = 0, objects = 0;
  return rounds.map(r => ({ ...r, spot: r.reply.spot && `spot${++spots}`, object: r.reply.object && `object${++objects}` }));
}

const m = (v: number) => `${Math.round(v * 100) / 100} m`;
export const inWords = ({ right, away, up }: Way) => [
  Math.abs(right) >= 0.05 && `${m(Math.abs(right))} ${right > 0 ? "right" : "left"}`, Math.abs(away) >= 0.05 && `${m(Math.abs(away))} ${away > 0 ? "further away" : "closer to the player"}`,
  Math.abs(up) >= 0.05 && `${m(Math.abs(up))} ${up > 0 ? "higher" : "lower"}`,
].filter(Boolean).join(", ") || "right where it is";

/** What was asked and answered so far, for the model. */
export function tell(rounds: Round[]): string[] {
  return named(rounds).flatMap(({ ask, reply, spot, object }) => {
    const lines = [`You asked for ${ask.for === "choice" ? "a choice" : `a${/^[aeiou]/.test(ask.for) ? "n" : ""} ${ask.for}`}: “${ask.say}”${ask.options?.length ? ` (${ask.options.join(" / ")})` : ""}`];
    if (reply.choice !== undefined) lines.push(`Player: “${reply.choice}”`);
    if (reply.words !== undefined) lines.push(`Player, in words: “${reply.words}”`);
    if (reply.spot) {
      const { on, facing, from, keeps } = reply.spot;
      lines.push(`Player clicked ${spot}: on ${on}, ${facing === "up" ? "a surface facing up" : facing === "down" ? "a surface facing down, so the object would hang from it" : "the side of it, so the object would touch it there"}. From where the object stands now that is ${inWords(from)}.` +
        (keeps ? ` The object ${keeps > 0 ? `floats ${m(keeps)} over the ground` : `sits ${m(-keeps)} deep in the ground`} now and would there too.` : "") + ` To put it there, move with "to": "${spot}" and no numbers.`);
    }
    if (reply.part) lines.push(`Player clicked the part ${JSON.stringify(reply.part.name)} of the object, ${Math.round(reply.part.height * 100)}% of the way up. "click" is that spot now.`);
    if (reply.object) {
      const { name, size, from, color, shine, metal, glow, textured, beside } = reply.object;
      lines.push(`Player clicked ${object}: ${name}, ${size.map(m).join(" × ")}${color ? `, colour ${color}` : ""}${textured ? " with a picture texture on it" : ""}${shine === undefined ? "" : `, shine ${shine}`}${metal ? `, metal ${metal}` : ""}${glow ? `, glows ${glow}` : ""}. From the object of the note that is ${inWords(from)}.` +
        (Object.keys(beside).length ? ` To put the object of the note at one of its sides as the player sees it, move with "to": ${Object.keys(beside).map(s => `"${object} ${s}"`).join(" or ")}.` : ""));
    }
    return lines;
  });
}
