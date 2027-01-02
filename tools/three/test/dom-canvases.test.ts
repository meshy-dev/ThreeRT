import assert from "node:assert/strict";
import { test } from "node:test";
import { canvases } from "./browser/canvas.ts";
import { page } from "./browser/page.ts";

const html = '<html><body><p>1</p><canvas id="map" width="608" height="676"></canvas></body></html>';

test("a view that fetches pixels is told of every canvas that was drawn on, whatever its size, and given no picture", async () => {
  const { natives, encoded } = canvases(), { doc, sent, sys } = page(html, { canvasPixels: true }, natives);
  const map = doc.getElementById("map"), ctx = map.getContext("2d");
  const fill = (to = ctx) => { to.fillStyle = "#ff0000"; to.fillRect(0, 0, 9, 9); };
  const told = async () => JSON.parse(JSON.stringify((await sent())?.canvases ?? null));
  fill();
  assert.deepEqual(await told(), [[map.__trtKey, 1]]);
  assert.equal(await sent(), undefined, "nothing is said while nothing is drawn");
  fill();
  assert.deepEqual(await told(), [[map.__trtKey, 1]], "the next turn says it again");
  map.toBlob(() => {});
  const made = encoded();
  assert.equal(await sent(), undefined, "one that is exported is no different");
  // Another size empties the view's canvas: it hears of both in one message.
  map.width = 300;
  fill();
  const update = await sent();
  assert.deepEqual([update.patches[0].attrs.width, update.canvases.length], ["300", 1]);
  const other = doc.createElement("canvas");
  fill(other.getContext("2d"));
  assert.equal(await sent(), undefined, "one that is not in the page is nobody's business");
  doc.body.append(other);
  assert.deepEqual(await told(), [[other.__trtKey, 2]]);
  // A view that is new has nothing of them.
  assert.equal(sys.hudFlush(1e6, true).canvases.length, 2);
  assert.equal(encoded(), made);
});

test("a view that cannot is given pictures, as before", async () => {
  const { natives, encoded } = canvases(), { doc, sent } = page(html.replace("608", "200"), undefined, natives);
  doc.getElementById("map").getContext("2d").fillRect(0, 0, 9, 9);
  const update = await sent();
  assert.deepEqual([update.images.length, "canvases" in update, encoded()], [1, false, 1]);
});
