/** Options of threert edit that take a value. */
export const editValueFlags = ["plan", "step", "copy", "up", "at", "facing", "expect", "note", "model", "effort", "turn", "with", "part"];

const place = ["copy", "up", "at", "facing"];
/** The options each command takes, next to --project and --json. Any other is refused: an ignored --dry-run or --copy would change the real thing. */
export const editOptions: Record<string, string[]> = {
  play: ["web", "port", "no-open", "out", "entry", "html", "assets", "model", "effort"], list: [], ops: [],
  show: [...place, "expect"], apply: ["plan", "step", ...place, "note", "expect", "dry-run"], set: ["copy", "expect", "dry-run"],
  replace: ["with", "part", "copy", "note", "expect", "dry-run"], undo: ["expect"], redo: ["expect"], history: ["expect"], export: ["out", "expect"], preview: ["out", "turn", "copy", "up", "expect"],
  note: [...place, "expect", "dry-run", "model", "effort"],
};
