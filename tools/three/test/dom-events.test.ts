// Where an event goes, and what a listener is told of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "./browser/page.ts";

test("an event leaves a shadow tree if it is composed, and has the host as its target there", () => {
  const { run } = page("<!doctype html><html><body><p id=a>a</p></body></html>");
  run("globalThis.said = []; globalThis.say = (...what) => said.push(what.join(' ')); globalThis.$ = (id) => document.getElementById(id);");
  run(`const root = $('a').attachShadow({ mode: 'open' }); root.innerHTML = '<b>b</b>'; const b = root.querySelector('b');
    for (const [name, at] of Object.entries({ b, root, host: $('a'), body: document.body, window })) for (const capture of [false, true])
      at.addEventListener('it', function (e) { say(name, capture ? 'down' : 'up', e.eventPhase, e.target === b ? 'inner' : e.target.id, this === at && e.currentTarget === at); }, capture);
    b.dispatchEvent(new Event('it', { bubbles: true })); say('-'); b.dispatchEvent(new Event('it', { composed: true })); say('-'); b.dispatchEvent(new Event('it', { composed: true, bubbles: true }))`);
  const down = ["window down 1 a true", "body down 1 a true", "host down 2 a true", "root down 1 inner true", "b down 2 inner true"], up = ["b up 2 inner true", "root up 3 inner true", "host up 2 a true", "body up 3 a true", "window up 3 a true"];
  assert.deepEqual(Array.from(run("said")), [...down.slice(3), ...up.slice(0, 2), "-", ...down, up[0], up[2], "-", ...down, ...up]);
});

test("the window is the target of its own events, by every name", () => {
  const { run } = page();
  assert.equal(run("{ let seen = []; window.addEventListener('it', function (e) { seen.push(this === window, e.target === window); }); addEventListener('it', (e) => seen.push(e.currentTarget === window)); onstorage = () => seen.push('storage'); dispatchEvent(new Event('it')); window.dispatchEvent(new Event('storage')); onstorage = null; self.dispatchEvent(new Event('storage')); seen.join(); }"),
    "true,true,true,storage");
});
