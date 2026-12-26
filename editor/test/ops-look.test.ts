// Operations that change an object's look, and a check that no operation is left untested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATIONS } from "../asset/ops.ts";
import { everywhere, run } from "./samples.ts";
const look = ["recolor", "shade", "finish", "cover", "glow"];
everywhere(look);
test("a glow turned down to nothing switches the light off", () => {
  const lamp = (strength: number) => run("lantern", { add: [{ op: "glow", part: "Lamp", strength }] }).after.parts.find(p => p.name === "Lamp")!.look.emissive;
  assert.deepEqual([lamp(0), lamp(2).some(v => v > 0)], [[0, 0, 0], true]);
});
test("every operation is tested here or in ops-shape.test.ts", () => {
  assert.deepEqual(Object.keys(OPERATIONS).sort(), ["flatten", "scale", "taper", "roughen", "smooth", "round", "push", "lean", "twist", ...look].sort());
});
