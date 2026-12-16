import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { cards, detect, versionOf } from "../discover.ts";
import { validateManifestSchema } from "../manifest.ts";
import { loadCatalogManifests, readSources } from "../sources.ts";
import { entriesLock } from "../../tools/plan-cache.ts";

test("every catalog game has one valid self-contained threert.json manifest and verified plan lock", () => {
  const gamesDir = join(import.meta.dirname, "..", "games");
  const manifests = loadCatalogManifests(gamesDir);
  assert.equal(manifests.length, 6);

  const { catalog, hosted } = readSources();
  assert.equal(hosted.length, 6);
  const solo = hosted.filter(g => !g.roomRequired);
  assert.equal(solo.length, 5);

  const lock = entriesLock(hosted);
  assert.equal(lock.size, 5);

  for (const m of manifests) {
    assert.deepEqual(validateManifestSchema(m), []);
    if (m.origin?.mode !== "external-lobby") {
      assert.ok(m.origin?.playUrl && m.origin.entrySha256 && m.entry);
      assert.equal(versionOf(m.origin.slug, m.origin.playUrl), m.origin.upstreamVersion);
      assert.ok((m.quality?.gpu?.length ?? 0) >= 3, `${m.id} declares a multi-step GPU quality ladder`);
      assert.ok(m.trial?.boot?.length, `${m.id} declares a declarative trial`);
    }
  }
  assert.ok(catalog.games.some(g => g.slug === "showcase"));
  assert.ok(catalog.games.some(g => g.slug === "open"));
});

test("no legacy tuning scripts or game-specific conditionals remain in generic runtime, controls, trial or UI", () => {
  const androidRoot = resolve(import.meta.dirname, "../..");
  assert.equal(existsSync(join(androidRoot, "catalog/tuning")), false, "catalog/tuning directory deleted");
  assert.equal(existsSync(join(androidRoot, "catalog/profiles.ts")), false, "catalog/profiles.ts deleted");
  assert.equal(existsSync(join(androidRoot, "catalog/land.json")), false, "catalog/land.json deleted");

  const forbidden = /\b(demolition-derby|snowball-showdown|ent-neck|neon-air-hockey|8-seconds|neon-coast|PrevCar|NextCar|sb-touch)\b/;
  const genericFiles = [
    ...readdirSync(join(androidRoot, "runtime"))
      .filter(f => f.endsWith(".ts"))
      .map(f => join(androidRoot, "runtime", f)),
    join(androidRoot, "catalog/controls.ts"),
    join(androidRoot, "catalog/trial.ts"),
    join(androidRoot, "catalog/pad.ts"),
    join(androidRoot, "catalog/player.ts"),
    join(androidRoot, "ui/guide.ts"),
    join(androidRoot, "ui/art.ts"),
    join(androidRoot, "ui/library.ts"),
    join(androidRoot, "bench/reference.ts"),
    join(androidRoot, "tools/plan.ts"),
    join(androidRoot, "tools/prepare.ts"),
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
