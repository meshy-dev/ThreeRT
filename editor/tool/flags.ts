/** Options of threert edit that take a value. */
export const editValueFlags = ["plan", "step", "copy", "up", "at", "facing", "expect", "note", "with", "part"];

const place = ["copy", "up", "at", "facing"];
/** The options each command takes, next to --project and --json. Any other is refused: an ignored --dry-run or --copy would change the real thing. */
export const editOptions: Record<string, string[]> = {
  list: [], ops: [], show: ["copy", "up", "expect"], apply: ["plan", "step", ...place, "note", "expect", "dry-run"], set: ["copy", "expect", "dry-run"],
  replace: ["with", "part", "copy", "note", "expect", "dry-run"], undo: ["expect"], redo: ["expect"], history: ["expect"], export: ["out", "expect"],
};
