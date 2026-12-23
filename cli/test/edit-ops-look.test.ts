// Operations that change an object's look, and a check that no operation is left untested.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OPERATIONS } from "../src/edit-ops.ts";
import { everywhere } from "./edit-samples.ts";
const look = ["recolor", "shade", "finish", "cover", "glow"];
everywhere(look);
test("every operation is tested in one of the two files", () => {
  assert.deepEqual(Object.keys(OPERATIONS).sort(), ["flatten", "scale", "taper", "roughen", "smooth", "round", "push", "lean", "twist", ...look].sort());
});
