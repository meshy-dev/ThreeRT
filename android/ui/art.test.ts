import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCovers } from "./art.ts";

test("a cover is decoded once, and again when its picture is replaced", async () => {
  const seen: string[] = [];
  (globalThis as any).createImageBitmap = async (blob: Blob) => { seen.push(await blob.text()); return {}; };
  const at = (text: string) => ({ "github.com/a/b": "data:image/webp;base64," + btoa(text) });
  assert.equal(await decodeCovers(at("one")), true);
  assert.equal(await decodeCovers(at("one")), false);
  // The same title, another poster: the library kept painting the first one.
  assert.equal(await decodeCovers(at("two")), true);
  assert.deepEqual(seen, ["one", "two"]);
});
