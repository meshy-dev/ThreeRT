// Pictures of the objects as the notes find them, for the setup that sends one along. Drawn once:
//   node cli/live-edit/bench/pictures.ts
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { evaluate } from "../../src/edit-plan.ts";
import { saveModel } from "../../src/edit-model.ts";
import { Preview } from "../../src/edit-preview.ts";
import { caseOf, OUT, readNotes, type Note } from "./cases.ts";

const fileOf = (n: Note) => join(OUT, "pictures", `${caseOf(n).clicked.copy.replace("#", "")}${n.given ? "-" + n.given : ""}.jpg`);
export function pictureOf(n: Note): Uint8Array {
  if (!existsSync(fileOf(n))) throw new Error("There are no pictures yet. Run pictures.ts first.");
  return readFileSync(fileOf(n));
}

if (process.argv[1] === import.meta.filename) {
  const p = new Preview(resolve(import.meta.dirname, "../../../out/host/threert-hybrid"), resolve(OUT, "../preview"));
  await p.start("640x480");
  for (const n of [...readNotes("tuning"), ...readNotes("hard"), ...readNotes("unseen").map(({ id, object, copy, given, click }) => ({ id, object, copy, given, click }) as Note)]) {
    const file = fileOf(n), png = file.replace(/jpg$/, "png"), c = caseOf(n), { bytes, model } = c.store.source(c.key), { steps } = c.store.get(c.key);
    if (existsSync(file)) continue;
    mkdirSync(join(OUT, "pictures"), { recursive: true });
    await p.shoot(steps.length ? saveModel(bytes, model, evaluate(model, steps, c.clicked.copy).model, {}) : bytes, png, { up: c.place.up, turn: 8 });
    execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "80", png, "--out", file], { stdio: "ignore" });
    console.log(file);
  }
  await p.close();
  process.exit(0);
}
