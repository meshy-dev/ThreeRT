// What the 2D canvases of a page show in the real presentation script (tools/three/test/browser/view.ts).
// Usage: node tools/check-dom-canvases.ts
import assert from "node:assert/strict";
import { canvases } from "./three/test/browser/canvas.ts";
import { joined, launch } from "./three/test/browser/view.ts";

const { natives, pixels } = canvases(), browser = await launch();
/** How often the view has asked, and what holds its answers back. */
let asked = 0, held = Promise.resolve();
const { doc, view, turn } = await joined(browser, `<html><body><canvas id=map width=608 height=676></canvas><canvas id=away width=40 height=40 style="display: none"></canvas></body></html>`,
  (view) => view.route("**/.canvas/*", async (route) => {
    asked++;
    await held;
    await route.fulfill({ body: pixels(Number(route.request().url().split("/").pop())) });
  }), { canvasPixels: true }, natives);
const fill = (id: string, color: string) => {
  const ctx = doc.getElementById(id).getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 999, 999);
};
const shows = (id: string) => view.evaluate((id) => {
  const canvas = document.getElementById(id) as HTMLCanvasElement;
  return [canvas.width, ...canvas.getContext("2d")!.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data].join();
}, id);
/** Waits until the canvas shows this. */
async function comes(id: string, expected: string, what: string) {
  for (let i = 0; i < 100 && await shows(id) !== expected; i++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(await shows(id), expected, what);
}

fill("map", "#ff0000");
fill("away", "#00ff00");
await turn(true);
await comes("map", "608,255,0,0,255", "a large canvas is shown");
await turn();
assert.equal(asked, 1, "one that cannot be seen is not fetched, nor one that stays the same");

let go!: () => void;
held = new Promise((done) => { go = done; });
for (const color of ["#110000", "#220000", "#330000", "#440000"]) { fill("map", color); await turn(); }
assert.equal(asked, 2, "one picture is on its way at a time");
go();
await comes("map", "608,68,0,0,255", "the newest is shown");
await turn();
assert.ok(asked <= 3, `and none of those between (${asked} were fetched)`);

fill("away", "#0000ff");
await turn();
const before = asked;
doc.getElementById("away").style.display = "";
await turn();
await comes("away", "40,0,0,255,255", "one that comes into sight shows what was drawn meanwhile");
assert.equal(asked, before + 1);

// A page often empties its canvas this way, each time it draws.
doc.getElementById("map").width = 608;
await turn();
await comes("map", "608,0,0,0,0", "the same size again empties it");
doc.getElementById("map").width = 300;
fill("map", "rgba(0, 0, 255, 0.5)");
await turn();
await comes("map", "300,0,0,255,128", "another size");
await browser.close();
console.log("Canvases passed in the real view script");
