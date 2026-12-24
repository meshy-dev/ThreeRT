import { test } from "node:test";
import assert from "node:assert/strict";
import { afterTurns } from "../runtime/demand.ts";

test("markup is looked at after the page ran, and a page at rest has no timer", () => {
  const timers: (() => void)[] = [];
  let looks = 0, changed = false;
  const host: any = {
    setTimeout: (f: () => void) => timers.push(f),
    __rt: { timers() { for (const f of timers.splice(0)) f(); }, frame() {} },
    __androidEvent() {},
  };
  afterTurns(host, () => { looks++; }, () => changed);
  assert.equal(timers.length, 1);
  host.__rt.timers(0);
  assert.deepEqual([looks, timers.length], [1, 0]); // looked, and rests
  host.__rt.frame(0); host.__rt.frame(1); host.__androidEvent({}, null);
  assert.equal(timers.length, 1); // once for all of them
  changed = true; // another timer of the same turn wrote after the look
  host.__rt.timers(2);
  assert.deepEqual([looks, timers.length], [2, 1]);
  changed = false;
  host.__rt.timers(3);
  assert.deepEqual([looks, timers.length], [3, 0]);
  timers.push(() => {}); // the page's own
  host.__rt.timers(4);
  assert.equal(timers.length, 1);
});
