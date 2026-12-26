/** Options of threert edit that take a value. */
export const editValueFlags = ["plan", "step", "up", "at", "facing", "expect", "note"];

/** The options each command takes, next to --project and --json. Any other is refused: an ignored --dry-run would change the real thing. */
export const editOptions: Record<string, string[]> = {
  list: [], ops: [], show: ["up", "expect"], apply: ["plan", "step", "up", "at", "facing", "note", "expect", "dry-run"], set: ["expect", "dry-run"],
  undo: ["expect"], redo: ["expect"], history: ["expect"], export: ["out", "expect"],
};
