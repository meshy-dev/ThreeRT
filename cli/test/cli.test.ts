import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateManifest, loadManifest, shellConfig } from "../src/manifest.ts";
import { bundle } from "../src/bundle.ts";
import { resolveDevPath } from "../src/dev.ts";
import { init, titleOf, idOf } from "../src/init.ts";
import { parseArgs } from "../threert.ts";

const input = { gamepad: { needs: ["input.buttons"] }, touch: { needs: ["input.touch"], controls: "page" } };

function project(files: Record<string, string>, manifest: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "threert-cli-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  writeFileSync(join(root, "threert.json"), JSON.stringify({ name: "Test Game", id: "com.example.test", version: "1.0.0", build: 1, entry: "src/main.ts", input, ...manifest }));
  return root;
}

test("a valid manifest has no problems and defaults to 720p", () => {
  const root = project({ "src/main.ts": "" });
  assert.deepEqual(validateManifest(JSON.parse(readFileSync(join(root, "threert.json"), "utf8")), root), []);
  const m = loadManifest(root);
  assert.equal(m.resolution, 720);
  assert.deepEqual(Object.keys(shellConfig(m)), ["name", "id", "version", "build", "resolution", "input"]);
});

test("the manifest rejects bad ids, reserved ids, paths outside the project and unknown fields", () => {
  const root = project({ "src/main.ts": "", "icon.jpg": "" });
  const problems = (extra: Record<string, unknown>) => validateManifest({ name: "G", id: "com.example.g", version: "1", build: 1, entry: "src/main.ts", input, ...extra }, root);
  assert.match(problems({ id: "Com.Example" }).join(), /reverse-DNS/);
  assert.match(problems({ id: "nodots" }).join(), /reverse-DNS/);
  assert.match(problems({ id: "dev.threert.game" }).join(), /belongs to ThreeRT/);
  assert.match(problems({ entry: "../outside.ts" }).join(), /inside the project/);
  assert.match(problems({ entry: "src/missing.ts" }).join(), /does not exist/);
  assert.match(problems({ icon: "icon.jpg" }).join(), /PNG/);
  assert.match(problems({ resolution: 600 }).join(), /resolution/);
  assert.match(problems({ build: 0 }).join(), /build/);
  assert.match(problems({ version: "v1" }).join(), /version/);
  assert.match(problems({ colour: "red" }).join(), /unknown field colour/);
  assert.match(problems({ input: { touch: { needs: ["input.mouse"] } } }).join(), /input/);
  assert.throws(() => loadManifest(join(root, "nowhere")), /No threert.json/);
});

test("bundling maps three.js onto the runtime and stages the game's files", async () => {
  const root = project({
    "src/main.ts": `import * as THREE from "three/webgpu";\nimport { uniform } from "three/tsl";\nimport { OrbitControls } from "three/addons/controls/OrbitControls.js";\nconsole.log(THREE.REVISION, uniform, OrbitControls);\n`,
    "assets/level.json": "{}",
    "assets/.hidden": "secret",
    "icon.png": "png",
  }, { assets: "assets", icon: "icon.png" });
  const m = loadManifest(root);
  const out = await bundle(root, m, { release: true });
  const code = readFileSync(join(out.out, "game.js"), "utf8");
  assert.match(code, /globalThis\.THREE/);
  assert.match(code, /globalThis\.TSL/);
  assert.match(code, /class extends \w+\.Controls/, "the addon is bundled against the runtime's THREE");
  assert.ok(!/from\s*["']three/.test(code), "no import statements remain");
  assert.ok(existsSync(join(out.out, "assets/level.json")));
  assert.ok(!existsSync(join(out.out, "assets/.hidden")));
  assert.equal(readFileSync(join(out.out, "icon.png"), "utf8"), "png");
  assert.equal(JSON.parse(readFileSync(join(out.out, "app.json"), "utf8")).id, "com.example.test");
});

test("bundling refuses three.js paths the runtime does not provide", async () => {
  const root = project({ "src/main.ts": `import { Mesh } from "three/src/objects/Mesh.js";\nconsole.log(Mesh);\n` });
  await assert.rejects(bundle(root, loadManifest(root)), /Import three.js as "three"/);
  const missing = project({ "src/main.ts": `import x from "three/addons/nothing/Here.js";\nconsole.log(x);\n` });
  await assert.rejects(bundle(missing, loadManifest(missing)), /no addon/);
});

test("the dev server serves the build and the asset folder, nothing else", () => {
  const root = project({ "src/main.ts": "", "assets/a.png": "a", "secret.txt": "no" }, { assets: "assets" });
  const out = join(root, ".threert/dev");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "game.js"), "");
  const m = loadManifest(root);
  assert.equal(resolveDevPath(root, m, out, "/game.js"), join(out, "game.js"));
  assert.equal(resolveDevPath(root, m, out, "/assets/a.png?x=1"), join(root, "assets/a.png"));
  for (const bad of ["/secret.txt", "/threert.json", "/assets/../secret.txt", "/assets/%2e%2e/secret.txt", "/.threert/dev/game.js", "/", "/assets//a.png", "/assets/a.png%00"])
    assert.equal(resolveDevPath(root, m, out, bad), undefined, bad);
});

test("init names the project from its folder and refuses a folder in use", () => {
  assert.equal(titleOf("star-hop_2"), "Star Hop 2");
  assert.equal(idOf("Star Hop 2"), "com.example.starhop2");
  assert.equal(idOf("3D Racer"), "com.example.game3dracer");
  const parent = mkdtempSync(join(tmpdir(), "threert-init-"));
  const dir = join(parent, "moon-dash");
  const log = console.log;
  console.log = () => {};
  try { init(dir, {}); } finally { console.log = log; }
  const m = loadManifest(dir);
  assert.equal(m.name, "Moon Dash");
  assert.equal(m.id, "com.example.moondash");
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name, "moon-dash");
  assert.ok(!existsSync(join(dir, ".threert")) && !existsSync(join(dir, "node_modules")));
  assert.throws(() => init(dir, {}), /not empty/);
  assert.throws(() => init(join(parent, "bad"), { id: "dev.threert.bad" }), /belongs to ThreeRT/);
  assert.ok(!existsSync(join(parent, "bad")), "a failed init leaves nothing behind");
  rmSync(parent, { recursive: true, force: true });
});

test("arguments take values for the options that need them", () => {
  const args = parseArgs(["dev", "android", "--device", "abc", "--port=9000", "--release", "--project", "game"]);
  assert.deepEqual(args._, ["dev", "android"]);
  assert.equal(args.flags.get("device"), "abc");
  assert.equal(args.flags.get("port"), "9000");
  assert.equal(args.flags.get("release"), true);
  assert.equal(args.flags.get("project"), "game");
});
