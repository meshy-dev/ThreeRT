// Holds editor/INTENTION.md: every contract there names tests that exist, and those that no other test holds are here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { parseArgs } from "../../cli/threert.ts";
import { Recorded } from "../tool/claude.ts";
import { edit } from "../tool/command.ts";
import { DEFAULT, noteWriter, systemPrompt } from "../tool/llm.ts";
import { Store } from "../asset/store.ts";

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
  const rows = [...readFileSync(join(editor, "INTENTION.md"), "utf8").matchAll(/^\| (\d+) \| (.+?) \| (.+) \|$/gm)], known = new Map<string, string>();
  assert.ok(rows.length >= 19, "a contract was dropped");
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
    const text = readFileSync(join(editor, "sample", game, f), "utf8");
    assert.doesNotMatch(text, /from ["'][^"']*editor\/|import\(["'][^"']*editor\/|\bLiveEdit|threert edit/, `${game}/${f}`);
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
  const heard: string[] = [], use = new Recorded({ "make it red": [{ add: [{ op: "recolor", color: "#cc2211" }] }] }), { open } = use;
  use.open = () => { const talk = open.call(use), { ask } = talk; talk.ask = (content, part) => { heard.push(JSON.stringify(content)); return ask.call(talk, content, part); }; return talk; };
  await noteWriter({ use }).plan({ store: new Store(dir), key: "assets/lantern.glb", note: "make it red", place: { up: [0, 1, 0] }, rounds: [] });
  assert.equal(heard.length, 1);
  // The instructions are the same for every game. What comes with a note is about its object alone.
  for (const no of [secret, dir, "rock-yard", "crate", "mushroom", "sprout"]) assert.ok(!heard[0].includes(no), `${no} is in “${heard[0]}”`);
  for (const no of [secret, dir, "rock-yard", "lantern"]) assert.ok(!systemPrompt(DEFAULT).includes(no), `${no} is in the instructions`);
});
