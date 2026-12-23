// Everything that was tried, by name.
import type { Style } from "../../src/edit-llm.ts";

export interface Setup extends Partial<Style> {
  /** Send a picture of the object along. */
  picture?: boolean;
  /** An agent with the command line instead of one call. */
  agent?: "cli" | "cli-eyes";
}
const MORE = ["flatten", "scale", "taper", "roughen", "smooth", "push", "recolor", "shade", "finish", "cover"];
export const SETUPS: Record<string, Setup> = {
  // The same thing three times: how far apart two equal setups can come out, and a yardstick within each group.
  base: {}, "base-b": {}, "base-c": {},
  agent: { agent: "cli" }, "agent-eyes": { agent: "cli-eyes" },
  // Wording of the catalogue.
  "words-plain": { wording: "plain" }, "words-short": { wording: "short" }, "no-examples": { examples: false },
  // Number of operations.
  "ops-7": { ops: ["flatten", "scale", "roughen", "smooth", "push", "recolor", "cover"] }, "ops-10": { ops: MORE },
  // Description of the object.
  "object-brief": { object: "brief" }, "object-names": { object: "names" }, picture: { picture: true },
  // Format of the reply.
  "format-strict": { format: "strict" }, "format-pairs": { format: "pairs" }, "sliders-code": { sliders: "code" },
  // Candidates.
  "race-2": { race: 2 }, "race-3": { race: 3 },
  // Every process has answered an example before the note comes.
  primed: { primed: true }, "primed-race-2": { primed: true, race: 2 },
  // Effort and model.
  "effort-medium": { effort: "medium" }, "effort-high": { effort: "high" },
  sonnet: { model: "claude-sonnet-5-6" }, "sonnet-medium": { model: "claude-sonnet-5-6", effort: "medium" },
  haiku: { model: "claude-haiku-5-5" }, "haiku-medium": { model: "claude-haiku-5-5", effort: "medium" },
  // The best of the above together: what cost nothing alone, a short prompt, and the faster model with more help.
  "opus-brief-race": { object: "brief", race: 2 }, "opus-short": { object: "brief", wording: "plain", examples: false },
  "sonnet-race": { model: "claude-sonnet-5-6", race: 2 }, "sonnet-medium-picture": { model: "claude-sonnet-5-6", effort: "medium", picture: true },
};
