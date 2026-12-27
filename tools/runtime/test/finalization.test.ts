import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { finalize, looks, PageFinalizationRegistry } from "../../../runtime/js/core/finalization.ts";

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;
const collect = async () => { for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 1)); gc(); } };
const frames = (n: number) => { for (let i = 0; i < n; i++) finalize(); };

test("an engine that tells keeps its own registry", () => assert.equal(looks, false));

test("what is gone is told once, what is held is not", async () => {
  const told: unknown[] = [], registry = new PageFinalizationRegistry(held => told.push(held));
  const kept = Array.from({ length: 50 }, (_, i) => { const o = { i }; registry.register(o, i); return o; });
  (() => { for (let i = 100; i < 1000; i++) registry.register({ i }, i); })();
  await collect(); frames(600);
  assert.deepEqual(told.sort((a: any, b: any) => a - b), Array.from({ length: 900 }, (_, i) => i + 100));
  frames(600);
  assert.equal(told.length, 900);
  assert.equal(kept.length, 50);
});

test("unregister takes all of a token, and nothing else", async () => {
  const told: unknown[] = [], registry = new PageFinalizationRegistry(held => told.push(held)), token = {};
  (() => { for (let i = 0; i < 9; i++) registry.register({ i }, i, i % 3 === 0 ? token : undefined); })();
  assert.equal(registry.unregister(token), true);
  assert.equal(registry.unregister(token), false);
  await collect(); frames(5);
  assert.deepEqual(told.sort(), [1, 2, 4, 5, 7, 8]);
});

test("a registry nobody has goes, with all its callback can reach", async () => {
  const kept: object[] = [];
  const scene = (() => {
    const scene = {}, registry = new PageFinalizationRegistry(() => scene), o = {};
    registry.register(o, 1); kept.push(o);
    return new WeakRef(scene);
  })();
  await collect(); frames(2); await collect();
  assert.equal(scene.deref(), undefined);
});

test("a callback that fails does not stop the others", async t => {
  t.mock.method(console, "error", () => {});
  let told = 0;
  const registry = new PageFinalizationRegistry(() => { told++; throw new Error("no"); });
  (() => { for (let i = 0; i < 10; i++) registry.register({}, i); })();
  await collect(); frames(5);
  assert.equal(told, 10);
});
