import assert from "node:assert/strict";
import { test } from "node:test";
import { page } from "./browser/page.ts";

const html = '<!doctype html><html><body><main id="box"><i class="on"></i></main></body></html>';

test("a missing ID can appear, change and disappear before or after observer delivery", async () => {
  const { doc } = page(html);
  assert.equal(doc.getElementById("label"), null);
  const fragment = doc.createDocumentFragment(), group = doc.createElement("section");
  group.innerHTML = '<div><b id="label"></b></div>';
  fragment.append(group);
  doc.body.append(fragment);
  const label = group.querySelector("b");
  assert.equal(doc.getElementById("label"), label);
  label.id = "score";
  assert.equal(doc.getElementById("label"), null);
  assert.equal(doc.getElementById("score"), label);
  group.remove();
  label.remove();
  await Promise.resolve();
  assert.equal(doc.getElementById("score"), null);
  doc.body.append(label);
  assert.equal(doc.getElementById("score"), label);
});

test("reordered duplicate IDs preserve tree order and descendant lists are fresh snapshots", () => {
  const { doc } = page(html);
  const box = doc.getElementById("box"), first = doc.querySelectorAll("#box .on");
  assert.equal(first.length, 1);
  const other = box.cloneNode(true);
  doc.body.prepend(other);
  assert.equal(doc.getElementById("box"), other);
  const both = doc.querySelectorAll("#box .on");
  assert.equal(both.length, 2);
  assert.equal(both[0], other.firstElementChild);
  doc.body.append(other);
  assert.equal(doc.getElementById("box"), box);
  assert.equal(doc.querySelectorAll("#box .on")[0], first[0]);
  other.remove();
  const again = doc.querySelectorAll("#box .on");
  assert.notEqual(first, again);
  assert.equal(again.length, 1);
  box.firstElementChild.className = "off";
  assert.equal(doc.querySelectorAll("#box .on").length, 0);
  assert.equal(first.length, 1);
  assert.equal(both.length, 2);
});

test("a node inserted directly from a different document can still change its ID", () => {
  const { doc, g } = page(html);
  const other = new g.DOMParser().parseFromString(html, "text/html");
  const foreign = other.getElementById("box");
  foreign.id = "foreign";
  assert.equal(doc.getElementById("foreign"), null);
  doc.body.appendChild(foreign);
  assert.equal(doc.getElementById("foreign"), foreign);
  assert.equal(doc.querySelectorAll("#foreign .on").length, 1);
  foreign.id = "renamed";
  assert.equal(doc.getElementById("foreign"), null);
  assert.equal(doc.querySelectorAll("#foreign .on").length, 0);
  assert.equal(doc.getElementById("renamed"), foreign);
});

test("a document query does not invoke an element override of querySelectorAll", () => {
  const { doc } = page(html);
  const box = doc.getElementById("box");
  box.querySelectorAll = () => { throw new Error("element override"); };
  const found = doc.querySelectorAll("#box .on");
  assert.equal(found.length, 1);
  assert.equal(found[0], box.firstElementChild);
});

test("CSS roots follow the ID attribute even when an element shadows its id property", () => {
  const { doc } = page(html);
  const box = doc.getElementById("box");
  const other = box.cloneNode(true);
  Object.defineProperty(other, "id", { value: "different" });
  assert.equal(doc.getElementById("different"), null);
  assert.equal(doc.querySelectorAll("#box .on").length, 1);
  doc.body.append(other);
  assert.equal(doc.getElementById("different"), other);
  const both = doc.querySelectorAll("#box .on");
  assert.equal(both.length, 2);
  assert.equal(both[1], other.firstElementChild);
});
