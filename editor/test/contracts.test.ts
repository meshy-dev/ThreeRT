// Holds editor/INTENTION.md: every contract there names tests that exist, and those that no other test holds are here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve, sep } from "node:path";
import { after, test } from "node:test";
import { parseArgs } from "../../cli/threert.ts";
import { edit } from "../tool/command.ts";
import { bytesOf, elsewhere, roofed } from "./samples.ts";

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

test("every contract names the tests that hold it, and they exist", () => {
  const page = readFileSync(join(editor, "INTENTION.md"), "utf8"), rows = [...page.matchAll(/^\| (\d+) \| (.+?) \| (.+) \|$/gm)], known = new Map<string, string>();
  assert.ok(rows.length >= 9, "a contract was dropped");
  assert.deepEqual(rows.map(r => r[0]), page.match(/^\s*\|\s*\d.*$/gm), "a row that is not written as the others, or names no test");
  // A later contract can stand in any of the tables.
  assert.deepEqual(rows.map(r => Number(r[1])).sort((a, b) => a - b), rows.map((_, i) => i + 1), "each number once, and none left out");
  for (const [, n, what, by] of rows) {
    let held = 0;
    const lists = [...by.matchAll(/([\w.-]+\.test\.ts) (“[^”]+”(?:, “[^”]+”)*)/g)];
    assert.equal(lists.map(l => l[0]).join("; "), by, `${n}: that is no list of test files with their tests`);
    for (const [, file, names] of lists) {
      if (!known.has(file)) known.set(file, readFileSync(join(editor, "test", file), "utf8"));
      for (const [, name] of names.matchAll(/“([^”]+)”/g)) { held++; assert.ok(known.get(file)!.includes(`\ntest(${JSON.stringify(name)}, `), `${n}: ${file} has no test “${name}”`); }
    }
    assert.ok(held, `Nothing holds ${n}: “${what}”`);
  }
});

test("the rest of the repository uses the editor in one place", () => {
  const code = /^\.(ts|tsx|js|mjs|cjs|rs|swift|java|cs|kt|gradle|toml|wgsl)$/, users = files(repo, p => /(^|\/)(node_modules|out|target|dist|\..+)$/.test(p) || p === "editor")
    .filter(p => code.test(extname(p)) && !/\/tests?\//.test(p) && /["'`(/]editor\/|\b(join|resolve)\([^)]*["'`]editor["'`]/.test(readFileSync(join(repo, p), "utf8")));
  assert.deepEqual(users, ["cli/threert.ts"]);
});

test("whatever is done with an edit, the project's own files stay as they are", async t => {
  const dir = mkdtempSync(join(tmpdir(), "edit-contracts-")), hash = (p: string) => createHash("sha256").update(readFileSync(join(dir, p))).digest("hex");
  dirs.push(dir);
  cpSync(join(editor, "sample/rock-yard/assets"), join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "threert.json"), '{"assets":"assets"}\n');
  const own = () => files(dir, p => p === "edits" || p === ".threert").map(p => [p, hash(p)]), was = own();
  t.mock.method(console, "log", () => {});
  const run = (...args: string[]) => edit(parseArgs(["edit", ...args, "--project", dir])), back = join(dir, ".threert/back.glb");
  await run("apply", "rock", "--step", '{"op":"flatten","depth":0.4}');
  await run("apply", "crate", "--step", '{"op":"recolor","color":"#2255cc"}');
  await run("apply", "crate", "--step", '{"op":"move","right":2}');
  await run("set", "rock", "flatten1.depth", "0.2");
  await run("export", "crate", "--out", join(dir, ".threert/work"));
  writeFileSync(back, elsewhere(bytesOf("crate"), p => p.name === "Lid" ? roofed(p) : undefined));
  await run("replace", "crate", "--with", back, "--part", "Lid");
  for (const command of ["undo", "redo", "show", "history"]) await run(command, "crate");
  await run("list");
  assert.deepEqual(files(join(dir, "edits")).map(f => f.replace(/\w{16}/, "…")), ["assets-crate.json", "assets-rock.json", "parts/….glb"]);
  assert.deepEqual(own(), was);
  assert.ok(existsSync(join(dir, ".threert/edit/given.json")));
});
