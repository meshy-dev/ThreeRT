import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

// Run the real catalog and CLI against an isolated checkout. A stand-in
// bundler records calls without requiring a GPU or modifying out/ in the repo.
const tools = new URL("../../", import.meta.url);

test("build-scenes rejects unknown IDs before rebuilding any selected scene", (t) => {
  const root = mkdtempSync(join(tmpdir(), "threert-build-scenes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "tools"));
  mkdirSync(join(root, "scenes"));
  mkdirSync(join(root, "out/bundles"), { recursive: true });
  for (const file of ["build-scenes.ts", "catalog.ts"]) {
    copyFileSync(new URL(file, tools), join(root, "tools", file));
  }
  for (const id of ["cornell-box", "sun-room"]) writeFileSync(join(root, "scenes", id + ".ts"), "");
  writeFileSync(join(root, "tools/bundle-game.ts"), `
    import { writeFileSync } from "node:fs";
    export const repoRoot = new URL("../", import.meta.url).pathname;
    export async function bundleGame(src, out) {
      writeFileSync(out, src);
      return { out, bytes: 1, ms: 0 };
    }
  `);

  const out = join(root, "out/bundles");
  const existing = join(out, "cornell-box.js");
  writeFileSync(existing, "previous bundle");
  const run = (...ids: string[]) => spawnSync(process.execPath, [join(root, "tools/build-scenes.ts"), ...ids], {
    cwd: root, encoding: "utf8",
  });

  const invalid = run("cornell-box", "cornell-bxo", "constructor");
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /unknown scene IDs: "cornell-bxo", "constructor"/);
  assert.match(invalid.stderr, /Available scene IDs:.*cornell-box.*sun-room/);
  assert.equal(invalid.stdout, "");
  assert.deepEqual(readdirSync(out), ["cornell-box.js"]);
  assert.equal(readFileSync(existing, "utf8"), "previous bundle");

  const valid = run("sun-room");
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(readdirSync(out).sort(), ["cornell-box.js", "sun-room.js"]);
  assert.equal(readFileSync(existing, "utf8"), "previous bundle");
  assert.equal(readFileSync(join(out, "sun-room.js"), "utf8"), join(root, "scenes", "sun-room.ts"));
});
