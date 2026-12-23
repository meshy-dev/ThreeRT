import assert from "node:assert/strict";
import { test } from "node:test";
import type * as THREE from "three/webgpu";
import { VisibleTriangles } from "../src/hybrid-visible.ts";
import type { RayScene } from "../src/three-compat.ts";

test("every view hooks the renderer once and leaves it as it was", () => {
  let calls = 0;
  const draw = (..._: unknown[]) => { calls++; };
  const backend = { _draw: draw };
  const make = () => new VisibleTriangles({ backend } as unknown as THREE.WebGPURenderer, {} as GPUDevice, {} as RayScene);
  const a = make(), hooked = backend._draw, b = make();
  assert.ok(a.supported && b.supported);
  assert.notEqual(hooked, draw);
  assert.equal(backend._draw, hooked);
  backend._draw({ object: {}, geometry: {}, camera: {} });
  assert.equal(calls, 1);
  a.dispose();
  a.dispose();
  assert.equal(backend._draw, hooked);
  b.dispose();
  assert.equal(backend._draw, draw);

  // Someone else's hook on top of ours keeps working, and ours is not added again.
  const c = make(), inner = backend._draw;
  const outer: typeof inner = (...args) => inner(...args);
  backend._draw = outer;
  c.dispose();
  assert.equal(backend._draw, outer);
  const d = make();
  assert.equal(backend._draw, outer);
  assert.ok(d.supported);
  backend._draw({ object: {}, geometry: {}, camera: {} });
  assert.equal(calls, 2);
});
