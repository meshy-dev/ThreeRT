// `threert serve`, and the part of this repository that ThreeRT for macOS carries to run it (tools/project-tools.ts).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { serveProject, type Said } from "../src/serve.ts";
import { stageProjectTools } from "../../tools/project-tools.ts";

function folder(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "threert local ")));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function project(root: string, files: Record<string, string>, manifest: Record<string, unknown> = {}) {
  const all = { "threert.json": JSON.stringify({ name: "Test", id: "com.example.test", version: "1.0.0", build: 1, entry: "src/main.ts", input: { keyboard: { needs: ["input.pointer"] } }, ...manifest }), ...files };
  for (const [path, text] of Object.entries(all)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

/** What was said, one thing after another. */
function ear() {
  const said: Said[] = [], waiting: ((one: Said) => void)[] = [];
  return {
    hear(one: Said) { const next = waiting.shift(); if (next) next(one); else said.push(one); },
    next: () => said.length ? Promise.resolve(said.shift()!) : new Promise<Said>(done => waiting.push(done)),
    silent: () => said.length === 0,
  };
}
const text = async (url: string) => (await fetch(url)).text();
/** As editors and agents do it: a new file in the old one's place. */
function save(file: string, contents: string) { writeFileSync(file + ".new", contents); renameSync(file + ".new", file); }

test("serve has the package at its address, and again after each save of the code, the page, a file or threert.json", { timeout: 60000 }, async t => {
  const root = project(folder(t), { "src/main.ts": 'console.log("one");\n', "page.html": "<p>one</p>", "assets/a.json": "1" }, { html: "page.html", assets: "assets" });
  const { hear, next } = ear(), stop = await serveProject(root, hear);
  try {
    const serving = await next();
    assert.equal(serving.threert, "serving");
    const { url } = serving as Said & { url: string };
    const ready = async (why?: RegExp) => { const one = await next(); assert.equal(one.threert, "ready", JSON.stringify(one)); if (why) assert.match((one as { why: string }).why, why); };
    await ready();
    const plan = JSON.parse(await text(url + "/files.json"));
    assert.deepEqual([plan.name, plan.entry, Object.keys(plan.files).sort()], ["Test", "game.js", ["game.js", "index.html"]]);
    assert.match(await text(url + "/game.js"), /"one"/);
    assert.equal(await text(url + "/assets/a.json"), "1");
    save(join(root, "assets/a.json"), "2");
    await ready(/assets\/a\.json changed/);
    for (const word of ["two", "three"]) {
      save(join(root, "page.html"), `<p>${word}</p>`);
      await ready();
      assert.equal(await text(url + "/index.html"), `<p>${word}</p>`);
    }
    save(join(root, "src/main.ts"), "console.log(;\n");
    const failed = await next();
    assert.match(JSON.stringify(failed), /"failed".*main\.ts:1/);
    save(join(root, "threert.json"), "{");
    assert.match(JSON.stringify(await next()), /"failed".*not valid JSON/);
    writeFileSync(join(root, "src/other.ts"), 'console.log("other");\n');
    project(root, {}, { entry: "src/other.ts" });
    await ready();
    assert.match(await text(url + "/game.js"), /"other"/);
    assert.ok(!existsSync(join(root, ".threert")), "nothing is left in the project's folder");
  } finally { await stop(); }
});

test("the client's copy makes, builds and serves a project far from the repository", { timeout: 120000 }, async t => {
  const dir = folder(t), tools = join(dir, "Tools.app", "tools"), threert = join(tools, "cli/threert.ts");
  await stageProjectTools(tools);
  const env = { ...process.env, TMPDIR: join(dir, "tmp"), TEMP: join(dir, "tmp"), TMP: join(dir, "tmp") };
  mkdirSync(join(dir, "tmp"));
  const made = spawn(process.execPath, [threert, "init", join(dir, "My Room"), "--template", "raytraced"], { stdio: "ignore", env });
  assert.deepEqual(await once(made, "exit"), [0, null]);
  // What the client opens, it opens with a mouse.
  const manifest = JSON.parse(readFileSync(join(dir, "My Room/threert.json"), "utf8"));
  assert.equal(manifest.name, "My Room");
  assert.deepEqual(manifest.input.keyboard, { needs: ["input.pointer"] });
  // What is built into a game by its path: the check of its renderer, a mesh shader's test draw, the pad of older players.
  project(join(dir, "pad"), { "src/main.ts": 'import { OrbitControls } from "three/addons/controls/OrbitControls.js";\nconsole.log(OrbitControls);\n' },
    { rendererRequirements: { requiredFeatures: ["meshlet"] }, input: { gamepad: { needs: ["input.buttons"] } } });
  for (const [name, expected] of [["My Room", /assets\/room\.json/], ["pad", /OrbitControls[^]*resolveRenderer|resolveRenderer[^]*OrbitControls/]] as const) {
    const child = spawn(process.execPath, [threert, "serve", "--project", join(dir, name)], { stdio: ["pipe", "pipe", "inherit"], env });
    const { hear, next } = ear();
    createInterface({ input: child.stdout }).on("line", line => { if (line.startsWith('{"threert":')) hear(JSON.parse(line)); });
    const serving = await next() as Said & { url: string }, first = await next();
    assert.equal(first.threert, "ready", JSON.stringify(first));
    assert.match(await text(serving.url + "/game.js"), expected);
    child.stdin.end();
    assert.deepEqual(await once(child, "exit"), [0, null], "it ends with the client");
  }
  assert.deepEqual(readdirSync(join(dir, "tmp")).filter(name => name.startsWith("threert-")), []);
});
