import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { Fingers } from "../../hosts/browser/fingers.ts";
import { hudZoom } from "../../hosts/browser/zoom.ts";
import { compileHud, shareSource, split } from "../src/hud.ts";
import { validateManifest, type AppManifest } from "../src/manifest.ts";
import { REPO } from "../src/bundle.ts";
import { buildWeb, serveFolder } from "../src/web.ts";

const AT = join(import.meta.dirname, "hud"), file = (name: string) => join(AT, name);
const manifest = { name: "HUD", id: "com.example.hud", version: "1.0.0", build: 1, entry: "game.ts", hud: "hud.tsx", input: { touch: { needs: ["input.touch"], controls: "page" } } };
const bun = (() => { try { execFileSync("bun", ["--version"]); return false; } catch { return "PocketJS compiles with Bun, which is not installed"; } })();
let browser: Browser | undefined, none: string | false = bun;
if (!bun) try { browser = await chromium.launch({ channel: process.platform === "win32" ? "msedge" : "chrome" }); } catch { none = "no browser"; }

test("what the game imports too is shared, and the rest belongs to the HUD", async () => {
  const { own, shared, behind } = await split(file("game.ts"), file("hud.tsx"));
  assert.deepEqual(shared, [file("state.ts")]);
  assert.deepEqual([...own.keys()].map(f => basename(f)).sort(), ["hud.tsx", "place.ts"]);
  assert.deepEqual(behind.map(f => basename(f)).sort(), ["names.ts", "state.ts"]);
  assert.equal(shareSource(["/a.ts", "three"]), 'import * as shared0 from "/a.ts";\nimport * as shared1 from "three";\nglobalThis.__threertGame = [shared0, shared1];\n');
  const wrong = mkdtempSync(join(tmpdir(), "threert-hud-"));
  writeFileSync(join(wrong, "hud.tsx"), "export const x = 1;\n");
  writeFileSync(join(wrong, "game.ts"), 'import { x } from "./hud.tsx";\nconsole.log(x);\n');
  await assert.rejects(split(join(wrong, "game.ts"), join(wrong, "hud.tsx")), /imports the HUD/);
});

test("the files of a project's HUDs have to be in it", () => {
  assert.deepEqual(validateManifest(manifest, AT), []);
  assert.deepEqual(validateManifest({ ...manifest, hud: ["hud.tsx", "page.html"] }, AT), ["hud page.html does not exist"]);
  assert.deepEqual(validateManifest({ ...manifest, hud: "../hud.test.tsx" }, AT), ["hud must stay inside the project"]);
});

test("a HUD's pixels are whole ones of the screen, with at least 360 to its short side", () => {
  for (const [w, h, ratio, zoom] of [[1280, 720, 1, 2], [844, 390, 3, 3], [390, 844, 3, 3], [2560, 1440, 2, 8], [320, 320, 1, 1], [3840, 1080, 1, 4]] as const) assert.equal(hudZoom(w, h, ratio), zoom, `${w} × ${h} @${ratio}`);
});

test("a press has a frame of its own, where it began", () => {
  const fingers = new Fingers(), add = (type: string, pointerId: number, x: number) => fingers.add({ type: `pointer${type}`, pointerId, x, y: 5 }), take = () => fingers.take().map(c => [c.id, c.x, c.cancelled]);
  add("down", 7, 10); add("move", 7, 40); add("up", 7, 40); add("down", 9, 60);
  assert.deepEqual(take(), [[0, 10, false], [1, 60, false]]);
  // One goes and another comes: the second is a new finger.
  add("down", 8, 80);
  assert.deepEqual(take(), [[1, 60, false], [2, 80, false]]);
  add("move", 9, 61); add("move", 9, 62); add("cancel", 8, 0);
  assert.deepEqual(take(), [[1, 62, false], [2, 80, true]]);
  fingers.cancel();
  assert.deepEqual([take(), take()], [[[1, 62, true]], []]);
});

test("mistakes in a HUD are found where they are", { skip: bun }, async () => {
  const at = mkdtempSync(join(tmpdir(), "threert-hud-")), hud = join(at, "hud.tsx");
  writeFileSync(join(at, "game.ts"), 'import { hp } from "./state";\nconsole.log(hp);\n');
  writeFileSync(join(at, "state.ts"), "export const hp: number = 3;\n");
  writeFileSync(hud, 'import { mount } from "@pocketjs/framework";\nimport { Text } from "@pocketjs/framework/components";\nimport { hp } from "./state";\nconst wrong: string = hp;\nmount(() => <Text wide={3}>{wrong}</Text>);\n');
  await assert.rejects(compileHud({ game: join(at, "game.ts"), hud, host: join(REPO, "hosts/browser/pocket.host.json"), packages: REPO, work: join(REPO, "out/hud/test-mistakes") }), (e: Error) => /hud\.tsx:4:7: Type 'number' is not assignable to type 'string'/.test(e.message) && /hud\.tsx:5:19: .*wide/s.test(e.message));
});

test("in a page, the HUD takes the fingers on what it painted, and the scene gets the others", { skip: none }, async () => {
  const out = mkdtempSync(join(tmpdir(), "threert-hud-"));
  await buildWeb(AT, manifest as unknown as AppManifest, { out });
  assert.match(readFileSync(join(out, "index.html"), "utf8"), /<script type="module" src="game.js"><\/script>\n<\/body>/);
  const server = await serveFolder(out, 0), page = await browser!.newPage({ viewport: { width: 640, height: 360 }, hasTouch: true }), errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  type Seen = { log: string[]; moved: number };
  const run = <T>(code: string) => page.evaluate(code) as Promise<T>, take = async () => { await page.waitForTimeout(100); return run<Seen>("test.take()"); };
  const pixel = async (x: number, y: number) => {
    const shot = (await page.screenshot({ clip: { x, y, width: 1, height: 1 } })).toString("base64");
    return run<number[]>(`(async () => { const i = await createImageBitmap(await (await fetch("data:image/png;base64,${shot}")).blob()), c = new OffscreenCanvas(1, 1).getContext("2d"); c.drawImage(i, 0, 0); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); })()`);
  };
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await page.waitForSelector("canvas");
    await page.waitForTimeout(200);
    assert.deepEqual([await pixel(50, 40), await pixel(250, 40), await pixel(400, 300)], [[255, 0, 0], [0, 255, 0], [0, 0, 0]]);

    assert.equal(await run("test.told"), true);

    // A press on the button is the HUD's from beginning to end, and both have the same state.
    await page.mouse.click(50, 40);
    assert.deepEqual(await take(), { log: [], moved: 0 });
    assert.deepEqual(await run("[test.state.taps, test.turn]"), [1, 1]);
    await page.touchscreen.tap(50, 40);
    assert.deepEqual(await take(), { log: [], moved: 0 });
    // What the game does shows in the HUD, an exported `let` as well.
    assert.deepEqual(await pixel(230, 100), [0, 0, 0]);
    await run("(test.next(), test.next())");
    await page.waitForTimeout(100);
    assert.deepEqual([await run("test.turn"), await pixel(230, 100)], [4, [0, 0, 255]]);

    // Beside it, and on what lets fingers through.
    await page.mouse.click(400, 300);
    assert.deepEqual((await take()).log, ["pointerdown", "mousedown", "pointerup", "click"]);
    await page.mouse.click(250, 40);
    assert.deepEqual((await take()).log, ["pointerdown", "mousedown", "pointerup", "click"]);

    // A finger stays with whom it came down on.
    await page.mouse.move(50, 40); await page.mouse.down(); await page.mouse.move(400, 300, { steps: 4 }); await take(); await page.mouse.up();
    assert.deepEqual(await take(), { log: [], moved: 0 });
    assert.equal(await run("test.state.dragged"), 350);
    await page.mouse.move(400, 300); await page.mouse.down(); await page.mouse.move(50, 40, { steps: 4 }); await page.mouse.up();
    assert.deepEqual(await take(), { log: ["pointerdown", "mousedown", "pointerup", "click"], moved: -350 });
    assert.equal(await run("test.state.taps"), 2);

    // Two at once, one for each.
    const cdp = await page.context().newCDPSession(page), touch = (type: string, ...touchPoints: { x: number; y: number; id: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
    await touch("touchStart", { x: 50, y: 40, id: 1 });
    await touch("touchStart", { x: 50, y: 40, id: 1 }, { x: 400, y: 200, id: 2 });
    await touch("touchMove", { x: 52, y: 40, id: 1 }, { x: 460, y: 200, id: 2 });
    await touch("touchEnd");
    const both = await take();
    assert.deepEqual(both.log.filter(t => t.startsWith("pointer")), ["pointerdown", "pointerup"]);
    assert.equal(await run("test.state.taps"), 3);

    // The letters of a name that only the game has.
    const lit = async () => { const shot = await page.screenshot({ clip: { x: 20, y: 118, width: 80, height: 24 } }); return shot.length; };
    const before = await lit();
    await run('test.state.name = "Łódź"');
    await page.waitForTimeout(100);
    assert.notEqual(await lit(), before);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
    await browser!.close();
    server.close();
  }
});
