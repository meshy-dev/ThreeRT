import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const page: any = runInNewContext(readFileSync(new URL('../native/src/hypot.js', import.meta.url), 'utf8') + ';({ hypot: Math.hypot, Math })');
const { hypot } = page;

test('the quick Math.hypot answers like the engine’s', () => {
  for (const args of [[], [3], [-3, 4], [1, 2, 3], [0, 0, 0], [-0, 0, -0], [1e200, 1e200, 1], [1e-200, 2e-200, 2e-200], [Infinity, NaN, 1], [NaN, 1, 2],
    [-Infinity, 1, 2], ['3', '4', null], [undefined, 1, 2], [1, 2, 3, 4], [1e-160, 0, 0], [1, 1e-300, 0]] as any[][]) {
    const expected = Math.hypot(...args), got = hypot(...args);
    assert.ok(Object.is(got, expected) || Math.abs(got - expected) <= Math.abs(expected) * 4.5e-16, `${args}: ${got}, not ${expected}`);
  }
  assert.throws(() => hypot(1n, 2n, 3n), { name: 'TypeError' });
});

test('it looks like the engine’s', () => {
  const own = Object.getOwnPropertyDescriptor(page.Math, 'hypot')!, engine = Object.getOwnPropertyDescriptor(Math, 'hypot')!;
  assert.deepEqual([own.writable, own.enumerable, own.configurable, hypot.name, hypot.length], [engine.writable, engine.enumerable, engine.configurable, 'hypot', 2]);
  assert.throws(() => new hypot(1, 2, 3), { name: 'TypeError' });
});
