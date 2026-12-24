// Operations that change an object's look, and a check that no operation is left untested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLANNED } from "../asset/plan.ts";
import { everywhere } from "./samples.ts";
const look = ["recolor", "shade", "finish", "cover", "glow"];
everywhere(look);
// What moves is an object of the scene and no asset: place.test.ts.
test("every operation is tested here, in ops-shape.test.ts or in place.test.ts", () => {
  assert.deepEqual([...PLANNED].sort(), ["flatten", "scale", "taper", "roughen", "smooth", "round", "push", "lean", "twist", "move", ...look].sort());
});
