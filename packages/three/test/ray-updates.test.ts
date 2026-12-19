import { strict as assert } from "node:assert";
import { test } from "node:test";
import { RayUpdates, RAY_STRIDE, RAY_REBOUND } from "../../../webgpu/js/ray-updates.ts";

const matrix = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];

test("retained slots participate in removals, duplicate checks and failed transactions", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const a = add(1), b = add(2);
  assert.throws(() => u.retain(b), /Uncommitted/);
  u.build(() => 1);
  u.begin();
  u.retain(b);
  assert.throws(() => add(2), /Duplicate/);
  assert.throws(() => u.retain(b), /Duplicate/);
  assert.throws(() => u.build(() => { throw new Error("reject"); }), /reject/);
  u.begin();
  u.retain(b);
  u.retain(a);
  assert.equal(u.build(() => assert.fail("unexpected update")), -1);
  u.begin();
  u.retain(a);
  u.build((data, count) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(data[0], 0x80000000 + b);
    return 0;
  });
  u.begin();
  assert.throws(() => u.retain(b), /Uncommitted/);
  u.retain(a);
  assert.equal(add(3), b);
  u.build(() => 0);
  assert.equal(u.changes, 1);
});

test("retained runs use actual slot ids and respect holes, duplicates and rollback", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const slots = new Int32Array([add(1), add(2), add(3), add(4), add(5)]);
  assert.throws(() => u.retainRange(slots, 0, 5), /Uncommitted/);
  u.build(() => 1);
  u.begin();
  const shuffled = new Int32Array([0, 4, 1, 3, 2]);
  assert.equal(u.retainRange(shuffled, 1, 4), 4);
  assert.throws(() => u.retain(3), /Duplicate/);
  u.retain(0);
  assert.throws(() => u.retainRange(slots, 0, 1), /Duplicate/);
  assert.throws(() => u.build(() => { throw Error("retry"); }), /retry/);
  u.begin();
  u.retainRange(slots, 0, 5);
  assert.equal(u.build(() => assert.fail("unchanged retry")), -1);
  u.begin();
  u.retainRange(shuffled, 0, 4);
  u.build(() => 1);
  assert.equal(u.changes, 1);
  u.begin();
  assert.throws(() => u.retainRange(slots, 2, 3), /Uncommitted/);
  assert.throws(() => u.retainRange(slots, 0, 6), RangeError);
  assert.throws(() => u.retainRange(slots, -1, 1), RangeError);
  assert.throws(() => u.retainRange(slots, 0, 0), RangeError);
  assert.equal(add(6), 2);
  u.retainRange(shuffled, 0, 4);
  u.build(() => 0);
  assert.equal(u.changes, 1);
});

test("one moved instance out of 100,000 sends just its slot despite reordering", () => {
  const u = new RayUpdates();
  const add = (i: number) => u.add(i, 6, 3, 1, 0, 0, 0, 0, 5, matrix);
  u.begin();
  for (let i = 0; i < 100_000; i++) add(i);
  u.build((_, len) => { assert.equal(len, RAY_STRIDE * 100_000); return RAY_REBOUND | 1; });
  assert.equal(u.version, 1);
  u.begin();
  for (let i = 99_999; i >= 0; i--) {
    matrix[12] = i === 773 ? 42 : 0;
    assert.equal(add(i), i);
  }
  assert.equal(u.build((words, len) => {
    assert.equal(len, RAY_STRIDE);
    assert.equal(words[0], 773);
    assert.equal(new Float32Array(words.buffer)[12], 42);
    return 0;
  }), 0);
  assert.equal(u.version, 1);
  assert.equal(u.changes, 1);
  u.begin();
  for (let i = 0; i < 100_000; i++) { matrix[12] = i === 773 ? 42 : 0; add(i); }
  assert.equal(u.build(() => assert.fail("unexpected native build")), -1);
});

test("failed or abandoned gathers keep pending writes and removals", () => {
  const u = new RayUpdates();
  const add = (key: number, version = 0) => u.add(key, 19, 3, version, 0, 0, 0, 0, 1, matrix);
  u.begin();
  add(123); add(456);
  u.build(() => RAY_REBOUND | 1);
  u.begin(); add(123, 1);
  u.begin(); add(123, 1);
  assert.throws(() => u.build(() => { throw Error("rejected"); }), /rejected/);
  u.begin(); add(123, 1);
  u.build((data, count) => {
    assert.equal(count, 2 * RAY_STRIDE);
    assert.equal(data[0], 0);
    assert.equal(data[RAY_STRIDE], 0x80000001);
    return 1;
  });
  u.begin(); add(123, 1);
  assert.equal(add(789), 1);
  assert.throws(() => add(789), /Duplicate/);
  u.build(() => 0);
  assert.equal(u.changes, 1);
  assert.equal(u.version, 1);
});

test("only edited layouts join ray updates and rejected ranges never replace the last layout", () => {
  const u = new RayUpdates(), groups = new Uint32Array([0, 3, 1, 3, 3, 0]);
  const frame = (sections?: Uint32Array) => {
    u.begin();
    u.add(17, 42, 6, 0, 0, 0, 0, 0, 7, matrix);
    u.add(23, 42, 6, 0, 0, 0, 0, 0, 7, matrix, sections);
  };
  frame(groups);
  u.build((_, count, ranges) => {
    assert.equal(count, 2 * RAY_STRIDE);
    assert.deepEqual([...ranges!], [1, 2, ...groups]);
    return 2;
  });
  frame(groups.slice());
  assert.equal(u.build(() => assert.fail()), -1);
  groups[2] = 0;
  frame(groups);
  assert.throws(() => u.build(() => { throw Error("rejected"); }), /rejected/);
  frame(groups);
  u.build((_, count, ranges) => {
    assert.equal(count, RAY_STRIDE);
    assert.deepEqual([...ranges!], [1, 2, ...groups]);
    return 1;
  });
  frame();
  u.build((_, count, ranges) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(ranges, undefined);
    return 0;
  });
  frame();
  assert.equal(u.build(() => assert.fail()), -1);
});

test("deforming is an instance hint, preserves masks and commits only after success", () => {
  const u = new RayUpdates();
  const add = (hint: boolean, revision = 1) => u.add(7, 3, 3, revision, 0, 0, 0, 0, 0xff, matrix, undefined, hint);
  u.begin();
  assert.equal(add(false), 0);
  assert.equal(u.build(() => RAY_REBOUND | 1), 1);
  assert.equal(u.version, 1);
  u.begin();
  add(true);
  assert.throws(() => u.build(() => { throw new Error("reject"); }), /reject/);
  u.begin();
  add(true);
  assert.equal(u.build((data, length) => {
    assert.equal(length, 21);
    assert.equal(data[0], 1 << 29);
    assert.equal(data[8], 255);
    return [1, 0, 1, false];
  }), 1);
  u.begin();
  add(true, 2);
  assert.equal(u.build(() => [1, 1, 1, true]), 1);
  assert.equal(u.refits, 1);
  assert.equal(u.topRefit, true);
  assert.equal(u.qualityRebuilds, 0);
  assert.equal(u.sampled, 0);
  assert.equal(u.version, 1);
  u.begin();
  add(true, 3);
  assert.equal(u.build(() => [1, 0, 1, false, 1, 1]), 1);
  assert.equal(u.qualityRebuilds, 1);
  assert.equal(u.sampled, 1);
  u.begin();
  add(true, 3);
  assert.equal(u.build(() => assert.fail("unchanged")), -1);
  assert.equal(u.live, 1);
  assert.equal(u.refits, 0);
  assert.equal(u.qualityRebuilds, 0);
  assert.equal(u.sampled, 0);
  assert.equal(u.topRefit, false);
  u.begin();
  add(false, 3);
  u.build((data) => { assert.equal(data[0], 0); return 1; });
  assert.equal(u.changes, 1);
});
