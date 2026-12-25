// Holds editor/INTENTION.md: every contract there names tests that exist, and those that no other test holds are here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { parseArgs } from "../../cli/threert.ts";
import { HOST, buildLive } from "../tool/build.ts";
import { Recorded } from "../tool/claude.ts";
import { edit } from "../tool/command.ts";
import { DEFAULT, noteWriter, systemPrompt } from "../tool/llm.ts";
import { Store } from "../asset/store.ts";
import type { Round } from "../asset/asks.ts";
import type { Vec3 } from "../asset/model.ts";
import type { Place } from "../asset/plan.ts";
import type { Clicked } from "../game/messages.ts";

const editor = resolve(import.meta.dirname, ".."), repo = resolve(editor, ".."), dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
/** Every file under a folder, by its path from there. */
function files(root: string, skip: (path: string) => boolean = () => false): string[] {
  const out: string[] = [], walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name), short = relative(root, path).split(sep).join("/");
      if (skip(short) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(path); else if (e.isFile()) out.push(short);
    }
  };
  walk(root);
  return out.sort();
}
function yard() {
  const dir = mkdtempSync(join(tmpdir(), "edit-contracts-"));
  dirs.push(dir);
  cpSync(join(editor, "sample/rock-yard"), dir, { recursive: true, filter: f => !/[\\/](\.threert|edits)([\\/]|$)/.test(f) });
  return dir;
}

test("every contract names the tests that hold it, and they exist", () => {
  const page = readFileSync(join(editor, "INTENTION.md"), "utf8"), rows = [...page.matchAll(/^\| (\d+) \| (.+?) \| (.+) \|$/gm)], known = new Map<string, string>();
  assert.ok(rows.length >= 19, "a contract was dropped");
  assert.deepEqual(rows.map(r => r[0]), page.match(/^\s*\|\s*\d.*$/gm), "a row that is not written as the others, or names no test");
  rows.forEach(([, n, what, by], i) => {
    assert.equal(Number(n), i + 1, `“${what}” has the wrong number`);
    let held = 0;
    const lists = [...by.matchAll(/([\w.-]+\.test\.ts) (“[^”]+”(?:, “[^”]+”)*)/g)];
    assert.equal(lists.map(l => l[0]).join("; "), by, `${n}: that is no list of test files with their tests`);
    for (const [, file, names] of lists) {
      if (!known.has(file)) known.set(file, readFileSync(join(editor, "test", file), "utf8"));
      for (const [, name] of names.matchAll(/“([^”]+)”/g)) { held++; assert.ok(known.get(file)!.includes(`\ntest(${JSON.stringify(name)}, `), `${n}: ${file} has no test “${name}”`); }
    }
    assert.ok(held, `Nothing holds ${n}: “${what}”`);
  });
});

test("the sample games know nothing of the editor", () => {
  for (const game of ["rock-yard", "odd-game"]) for (const f of files(join(editor, "sample", game), p => /^(edits|\.threert|node_modules|assets)$/.test(p))) {
    const text = readFileSync(join(editor, "sample", game, f), "utf8"), own = join(editor, "sample", game);
    assert.doesNotMatch(text, /(?:from|import\()\s*["'][^"']*editor\/|\bLiveEdit|\b__live\b|threert edit/, `${game}/${f}`);
    for (const [, from] of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g)) {
      const to = resolve(own, f, "..", from);
      assert.ok(!to.startsWith(editor + sep) || to.startsWith(own + sep), `${game}/${f} uses ${from}`);
    }
  }
});

test("the rest of the repository uses the editor in two places", () => {
  const code = /^\.(ts|tsx|js|mjs|cjs|rs|swift|java|cs|kt|gradle|toml|wgsl)$/, users = files(repo, p => /(^|\/)(node_modules|out|target|dist|\.git|\.threert)$/.test(p) || p === "editor")
    .filter(p => code.test(extname(p)) && !/\/test\//.test(p) && /["'(/]editor\/(game|asset|tool|release|preview)\//.test(readFileSync(join(repo, p), "utf8")));
  assert.deepEqual(users, ["cli/threert.ts", "tools/build.ts"]);
  // The builds take the saved edits along by way of one file.
  assert.deepEqual([...new Set(readFileSync(join(repo, "tools/build.ts"), "utf8").match(/editor\/[\w./-]+/g))], ["editor/release/edits.ts"]);
});

test("whatever is done with an edit, the project's own files stay as they are", async t => {
  const dir = yard(), own = () => files(dir, p => p === "edits" || p === ".threert").map(p => [p, createHash("sha256").update(readFileSync(join(dir, p))).digest("hex")]), was = own();
  t.mock.method(console, "log", () => {});
  const run = (...args: string[]) => edit(parseArgs(["edit", ...args, "--project", dir]));
  await run("apply", "rock", "--step", '{"op":"flatten","depth":0.4}');
  await run("apply", "crate", "--step", '{"op":"recolor","color":"#2255cc"}', "--step", '{"op":"move","right":2}');
  await run("set", "rock", "flatten1.depth", "0.2");
  await run("export", "crate", "--out", join(dir, ".threert/work"));
  cpSync(join(dir, "assets/mushroom.glb"), join(dir, ".threert/work/back.glb"));
  await run("replace", "mushroom", "--with", join(dir, ".threert/work/back.glb")).catch((e: Error) => assert.match(e.message, /nothing|same|no change/i));
  await run("undo", "rock");
  await run("redo", "rock");
  assert.ok(existsSync(join(dir, "edits")));
  assert.deepEqual(own(), was);
});

test("the model hears nothing of the game but the clicked object", async () => {
  const dir = yard(), secret = "Zanzibar";
  for (const f of ["src/main.ts", "threert.json", "README.md", "CLAUDE.md"]) writeFileSync(join(dir, f), existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8").replaceAll("Rock Yard", secret) + (f.endsWith(".json") ? "" : `\n// ${secret}\n`) : secret);
  const heard: string[] = [], red = { add: [{ op: "recolor", color: "#cc2211" }] }, use = new Recorded({ "make it red": [red], "make it red +4": [red] }), { open } = use;
  use.open = () => { const talk = open.call(use), { ask } = talk; talk.ask = (content, part) => { heard.push(JSON.stringify(content)); return ask.call(talk, content, part); }; return talk; };
  await noteWriter({ use }).plan({ store: new Store(dir), key: "assets/lantern.glb", note: "make it red", place: { up: [0, 1, 0] }, rounds: [] });
  assert.equal(heard.length, 1);
  // What is clicked in a game: the object, what of it can move with the groups around it, and then what the player points at.
  const thing = (up: number) => ({ part: "2/0", up, about: [0, 0, 0] as Vec3 }), place: Place = { up: [0, 1, 0], sight: { right: [1, 0, 0], away: [0, 0, -1] }, things: { piece: thing(0), object: thing(1), group: thing(2) } };
  const clicked: Clicked = { copy: "lantern#1", copies: 1, part: "Lamp", facing: "side", height: 0.8, size: [0.4, 1.6, 0.4], textured: false, animated: false,
    things: [{ name: "piece", label: "Lamp", meshes: 1, size: [0.3, 0.3, 0.3] }, { name: "object", label: "lantern", meshes: 4, size: [0.4, 1.6, 0.4] }, { name: "group", label: "street", meshes: 9, size: [8, 3, 2] }] };
  const from = { right: 2, away: 1, up: 0 }, rounds: Round[] = [
    { ask: { for: "place", say: "Where to?" }, reply: { spot: { on: "the floor", facing: "up", from, moves: { object: [2, 0, -1] } } } },
    { ask: { for: "object", say: "Next to which?" }, reply: { object: { name: "bench", size: [2, 1, 1], from, color: "#aa7744", shine: 0.2, beside: { left: { object: [1, 0, -1] } } } } },
    { ask: { for: "part", say: "Which part?" }, reply: { part: { name: "Cap", at: [0, 1.6, 0], facing: [0, 1, 0], side: "top", height: 1 } } },
    { ask: { for: "choice", say: "Which red?", options: ["dark", "bright"] }, reply: { choice: "dark" } },
  ];
  const about = [
    "Object: lantern, 0.4 m × 1.6 m × 0.4 m (width × height × depth)", "Parts, from bottom to top:",
    "- Base: 0% to 11% of the height, dark grey #3c4146, satin (shine 0.58), metal", "- Post: 11% to 68% of the height, dark grey #3c4146, satin (shine 0.58), metal",
    "- Lamp: 68% to 88% of the height, pale yellow #f2e2a4, shiny (shine 0.7), not metal, glows", "- Cap: 88% to 100% of the height, dark grey #3c4146, satin (shine 0.58), metal",
    "Clicked: Lamp, on the side, 80% of the way up",
    "Can move as one: piece = Lamp, 0.3 m × 0.3 m × 0.3 m; object = lantern (4 meshes together), 0.4 m × 1.6 m × 0.4 m; group = street (9 meshes together), 8 m × 3 m × 2 m",
    "Edits so far: none", "Note: make it red",
  ], pointed = [
    "You asked for a place: “Where to?”", 'Player clicked spot1: on the floor, a surface facing up. From where the object stands now that is 2 m right, 1 m further away. To put it there, move with "to": "spot1" and no numbers.',
    "You asked for an object: “Next to which?”", 'Player clicked object1: bench, 2 m × 1 m × 1 m, colour #aa7744, shine 0.2. From the object of the note that is 2 m right, 1 m further away. To put the object of the note at one of its sides as the player sees it, move with "to": "object1 left".',
    "You asked for a part: “Which part?”", 'Player clicked the part "Cap" of the object, 100% of the way up. "click" is that spot now.', "You asked for a choice: “Which red?” (dark / bright)", "Player: “dark”",
  ];
  for (const list of [[], rounds]) await noteWriter({ use }).plan({ store: new Store(dir), key: "assets/lantern.glb", note: "make it red", place, clicked, rounds: list });
  assert.deepEqual(heard.splice(1).map(h => (JSON.parse(h) as string).split("\n")), [about, [...about, ...pointed]]);
  // The instructions are the same for every game. What comes with a note is about its object alone.
  for (const no of [secret, dir, "rock-yard", "crate", "mushroom", "sprout"]) assert.ok(!heard[0].includes(no), `${no} is in “${heard[0]}”`);
  for (const no of [secret, dir, "rock-yard", "lantern"]) assert.ok(!systemPrompt(DEFAULT).includes(no), `${no} is in the instructions`);
});

test("opening a game does not run a program that lies in its folder", async () => {
  const project = yard(), desktop = join(project, ".threert/desktop");
  symlinkSync(join(repo, "node_modules"), join(project, "node_modules"));
  for (const name of ["threert-hybrid", "threert-hybrid.exe"]) cpSync(join(repo, "package.json"), join(desktop, name));
  assert.equal((await buildLive({ project })).binary, HOST);
  assert.ok(relative(project, HOST).startsWith(".."), HOST);
});
