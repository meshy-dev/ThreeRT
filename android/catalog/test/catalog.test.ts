import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { cards, detect, versionOf } from "../discover.ts";
import { validateManifestSchema, validateSplash, manifestToCatalogGame } from "../manifest.ts";
import { loadCatalogManifests, readSources } from "../sources.ts";
import { entriesLock } from "../../tools/plan-cache.ts";

test("every catalog game has one valid self-contained threert.json manifest and verified plan lock", () => {
  const gamesDir = join(import.meta.dirname, "..", "games");
  assert.equal(loadCatalogManifests(gamesDir).length, 5);
  assert.equal(existsSync(join(import.meta.dirname, "..", "ports")), false, "every hosted title is a Meshy Land title");

  const { catalog, hosted, manifests } = readSources();
  assert.equal(hosted.length, 5);
  // GitHub projects first (EdinburghRT ships listed), then Meshy Land, which shows by default only on handhelds.
  assert.deepEqual(catalog.sources.map(s => s.id), ["github", "meshy.land", "device"]);
  assert.deepEqual(catalog.sources.filter(s => s.handheldsOnly).map(s => s.id), ["meshy.land"]);
  // Meshy Land lists its titles by rank: Lockdown, Neon Coast and Brick Siege lead.
  assert.deepEqual(catalog.games.map(g => [g.slug, g.source]), [
    ["github.com/threert/EdinburghRT", "github"],
    ["lockdown", "meshy.land"], ["neon-coast-z2eikiyl4tnx", "meshy.land"], ["brick-siege", "meshy.land"],
    ["snowball-showdown-aziya2emdfxl", "meshy.land"], ["fall-line-x34scp663a2r", "meshy.land"], ["open", "device"],
  ]);
  const edinburgh = catalog.games[0] as Record<string, any>;
  assert.equal(edinburgh.repo, "threert/EdinburghRT");
  assert.equal(edinburgh.renderer, "hybrid");
  assert.match(edinburgh.package, /^https:\/\//);
  for (const g of hosted) assert.match(g.pageUrl, new RegExp("^https://meshy\\.land/games/"), g.slug);
  const solo = hosted.filter(g => !g.roomRequired);
  assert.equal(solo.length, 5);

  const lock = entriesLock(hosted);
  assert.equal(lock.size, 5);

  for (const m of manifests) {
    assert.deepEqual(validateManifestSchema(m), []);
    if (m.origin?.mode !== "external-lobby") {
      assert.ok(m.origin?.playUrl && m.origin.entrySha256 && m.entry);
      if (m.origin.playUrl.includes(".meshy.art/")) {
        assert.equal(versionOf(m.origin.slug, m.origin.playUrl), m.origin.upstreamVersion);
      }
      assert.ok((m.quality?.gpu?.length ?? 0) >= 3, `${m.id} declares a multi-step GPU quality ladder`);
      assert.ok(m.trial === "guest" || m.trial?.boot?.length, `${m.id} declares a declarative or guest trial`);
    }
  }
});

test("each hosted title carries a library cover, a 2:1 WebP beside its manifest", () => {
  const { catalog, hosted } = readSources();
  // And EdinburghRT, listed with its own cover (catalog/github/).
  assert.deepEqual(Object.keys(catalog.coverImages).sort(), [...hosted.map(g => g.slug), "github.com/threert/EdinburghRT"].sort());
  for (const [slug, url] of Object.entries(catalog.coverImages)) {
    const bytes = Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
    assert.ok(url.startsWith("data:image/webp;base64,"), slug);
    assert.equal(bytes.subarray(8, 12).toString("latin1"), "WEBP", slug);
    // VP8 frame header: 14-bit width and height after the start code. 512 × 256 is
    // what the launcher draws (PocketJS's largest texture), so more is only bytes.
    const at = bytes.indexOf(Buffer.from([0x9d, 0x01, 0x2a]));
    assert.deepEqual([bytes.readUInt16LE(at + 3) & 0x3fff, bytes.readUInt16LE(at + 5) & 0x3fff], [512, 256], slug);
    assert.ok(bytes.length < 48 * 1024, `${slug} cover stays small`);
  }
  // A launched game's boot carries its record, never the image.
  for (const g of catalog.games) assert.equal(JSON.stringify(g).includes("data:image"), false, g.slug);
});

test("a cover must be an image beside its manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "threert-cover-"));
  try {
    const dir = join(root, "games", "t");
    mkdirSync(dir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "..", "games", "brick-siege", "threert.json"), "utf8"));
    const write = (cover: string) => writeFileSync(join(dir, "threert.json"), JSON.stringify({ ...manifest, cover, origin: { ...manifest.origin, slug: "t" } }));
    for (const cover of ["missing.webp", "../cover.webp", "cover.gif"]) {
      write(cover);
      assert.throws(() => loadCatalogManifests(join(root, "games")), /must be a WebP, PNG or JPEG/, cover);
    }
    writeFileSync(join(dir, "cover.png"), "");
    write("cover.png");
    assert.equal(loadCatalogManifests(join(root, "games")).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no legacy tuning scripts or game-specific conditionals remain in generic runtime, controls, trial or UI", () => {
  const androidRoot = resolve(import.meta.dirname, "../..");
  assert.equal(existsSync(join(androidRoot, "catalog/tuning")), false, "catalog/tuning directory deleted");
  assert.equal(existsSync(join(androidRoot, "catalog/profiles.ts")), false, "catalog/profiles.ts deleted");
  assert.equal(existsSync(join(androidRoot, "catalog/land.json")), false, "catalog/land.json deleted");

  // Derive signatures for new entries too. Avoid generic one-word aliases like "open".
  const names = new Set(["PrevCar", "NextCar", "sb-touch", "_hinge", "8-seconds", "pulseMuzzle", "isGlowMapLight", "coatLength", "coatColour"]);
  for (const manifest of readSources().manifests) {
    for (const name of [manifest.id, manifest.origin?.slug, manifest.origin?.entrySha256, manifest.name]) {
      if (!name) continue;
      names.add(name);
      names.add(name.replace(/[ _]/g, "-"));
      names.add(name.replace(/-/g, "_"));
    }
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const forbidden = new RegExp([...names].map(escape).join("|"), "i");
  const genericFiles = [
    ...["runtime", "optimizer", "tools", "native/src", "app/src", "../raster/js", "../raster/src",
         "../runtime/js", "../runtime/dom", "../webgpu/js", "../webgpu/src",
         "../runtime/crates/canvas2d/src", "../runtime/crates/canvas2d-core/src"].flatMap(root =>
      readdirSync(join(androidRoot, root), { recursive: true, encoding: "utf8" })
        .filter(f => /\.(?:ts|rs|js|java)$/.test(f))
        .map(f => join(androidRoot, root, f))),
    join(androidRoot, "catalog/controls.ts"),
    join(androidRoot, "catalog/trial.ts"),
    join(androidRoot, "catalog/pad.ts"),
    join(androidRoot, "catalog/player.ts"),
    join(androidRoot, "ui/guide.ts"),
    join(androidRoot, "ui/art.ts"),
    join(androidRoot, "ui/library.ts"),
    join(androidRoot, "bench/reference.ts"),
    join(androidRoot, "bench/portable.ts"),
  ];

  for (const file of genericFiles) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, forbidden, `game-specific leak in ${file}`);
  }
});

test("discovery helpers parse Next flight cards and detect Three.js vs Unity bundles", () => {
  const html =
    '<a href="/games/alpha-1">A</a><a href="/games/beta-2">B</a>' +
    '<script>self.__next_f.push([1,"{\\"slug\\":\\"alpha-1\\",\\"genre\\":\\"arcade\\",\\"playersLast7Days\\":12}"])</script>' +
    '<script>self.__next_f.push([1,"{\\"slug\\":\\"beta-2\\",\\"genre\\":\\"racing\\",\\"playersLast7Days\\":40}"])</script>';
  assert.deepEqual(cards(html), [
    { slug: "beta-2", players: 40 },
    { slug: "alpha-1", players: 12 },
  ]);
  assert.equal(detect("createUnityInstance()"), "unity");
  assert.equal(detect("__THREE__; THREE.BufferGeometry; THREE.WebGPURenderer"), "webgpu");
  assert.equal(detect("__THREE__; THREE.BufferGeometry; THREE.WebGLRenderer"), "webgl");
});

test("a title's splash passes to the catalog record; the ThreeRT mark needs nothing", () => {
  const base = { id: "com.example.g", name: "G", version: "1", entry: "index.js", input: { gamepad: { needs: ["input.buttons"] } } };
  assert.equal("splash" in manifestToCatalogGame(base as any, "s"), false);
  assert.equal("splash" in manifestToCatalogGame({ ...base, splash: "threert" } as any, "s"), false);
  const own = { image: "title.png", background: "#000000", fit: "cover" as const };
  assert.deepEqual(manifestToCatalogGame({ ...base, splash: own } as any, "s").splash, own);
  assert.deepEqual(validateSplash(own), []);
  assert.match(validateSplash({ background: "#12345" }).join(), /splash.background/);
});

test("menuBindings are checked like bindings and need pointer-lock aim", () => {
  const base = { id: "com.example.g", name: "G", version: "1", entry: "index.js", input: { gamepad: { needs: ["input.buttons"] } } };
  const controls = (c: object) => validateManifestSchema({ ...base, controls: c }).join("\n");
  assert.doesNotMatch(controls({ aim: "relative", menuBindings: { a: "Enter", up: "ArrowUp" } }), /menuBindings/);
  assert.match(controls({ aim: "pointer", menuBindings: { a: "Enter" } }), /menuBindings needs aim: "relative"/);
  assert.match(controls({ aim: "relative", menuBindings: { z: "Enter" } }), /menuBindings has unknown button z/);
});

test("a ramped key binding names its key and a ramp of up to two seconds", () => {
  const base = { id: "com.example.g", name: "G", version: "1", entry: "index.js", input: { gamepad: { needs: ["input.buttons"] } } };
  const bind = (left: unknown) => validateManifestSchema({ ...base, controls: { bindings: { left } } }).join("\n");
  assert.doesNotMatch(bind({ key: "KeyA", ramp: .4 }), /bindings/);
  assert.match(bind({ key: "KeyA", ramp: 0 }), /left\.ramp must be seconds/);
  assert.match(bind({ key: "", ramp: .4 }), /left\.key must be a non-empty key code/);
  assert.match(bind({ key: "KeyA", ramp: .4, click: "#go" }), /one of click, touch or key/);
});

test("hosted resolution follows the device unless the author supplies a single ceiling", () => {
  const [game] = readSources().manifests;
  const bare = { ...game, resolution: undefined, quality: undefined };
  assert.equal(manifestToCatalogGame(bare,"catalog").resolution, undefined);
  assert.equal(manifestToCatalogGame({...bare,origin:undefined},"app").resolution, 720);
  const legacy = manifestToCatalogGame({...bare,quality:{maxResolution:540}},"catalog");
  assert.equal(legacy.resolution,540);
  assert.equal(legacy.quality,undefined);
  assert.deepEqual(legacy,manifestToCatalogGame({...bare,resolution:540},"catalog"));
});

test("the quality schema rejects unconsumed fields, contradictory inputs and unsafe selectors", () => {
  const [game] = readSources().manifests;
  const errors = (quality: unknown) => validateManifestSchema({ ...game, resolution: 720, quality }).join("\n");
  assert.equal(errors({maxResolution: 720, gpu: [{post: "full"}]}), "");
  assert.equal(errors({pageSelect: {id: "detail", auto: "0", performance: "low"}}), "");
  for (const pageSelect of [{id: "detail"}, {id: "#quality", auto: "low"}, {id: "a", quality: 0},
    {id: "a", auto: ""}, {id: "a", auto: "1", click: "#start"}])
    assert.match(errors({pageSelect}), /quality\.pageSelect/);
  for (const bad of [
    {hudCanvases: ["#map"]}, {hudCanvases: ["a","a"]}, {hudCanvases: []},
    {maxResolution: 540}, {variants: {}}, {devices: {}}, {gpu: []}, {cpu: Array(9).fill({})},
    {geometry: {packedAttributes: ["normal","normal"]}}, {geometry: {versionedQueries: "yes"}},
    {cpu: [{animDecimation: .5}]}, {cpu: [{audioVoices: -1}]}, {gpu: [{localLights: -1}]},
    {gpu: [{script: "skip"}]}, {gpu: [{omitObjects: ["*"]}]}, {gpu: [{omitObjects: ["a*b"]}]},
    {gpu: [{geometryLod: {ratio: .2, tolerance: .1, unknown: true}}]},
    {gpu: [{shaderFastMath: 1}]}, {gpu: [{exposure: NaN}]}, {gpu: [{shadows: "per-device"}]},
  ]) assert.match(errors(bad), /quality/, JSON.stringify(bad));
});

test("a standard gamepad needs controller input and has one stick owner", () => {
  const base = { id: "com.example.g", name: "G", version: "1", entry: "index.js",
    input: { gamepad: { needs: ["input.buttons"] } }, controls: { gamepad: "standard" } };
  const errors = (overrides: object) => validateManifestSchema({ ...base, ...overrides }).join("\n");
  assert.doesNotMatch(errors({}), /controls|companion/);
  assert.match(errors({ input: { touch: { needs: ["input.touch"], controls: "page" } } }), /requires input.gamepad/);
  assert.match(errors({ controls: { ...base.controls, stick: "wasd" } }), /cannot also synthesize/);
  assert.match(errors({ controls: { gamepad: "custom" } }), /must be "standard"/);
  for (const defaultTab of ["missing", ["controls"], 0])
    assert.match(errors({ companion: { defaultTab } }), /companion.defaultTab/);
});
