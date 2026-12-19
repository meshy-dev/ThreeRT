import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  admit, inputMode, inputModes, notice, pagePointer, validateInput,
  type Admission, type Capability, type Scheme, type TitleInput,
} from "../capabilities.ts";
import { cell, devices, shippedTitles } from "../admit.ts";
import { loadCatalogManifests, readSources } from "../sources.ts";

/** One line of admission.tsv's input column. Shared with android/tests/AdmissionTest.java. */
function parseInput(column: string): TitleInput | undefined {
  if (column === "-") return undefined;
  const input: TitleInput = {};
  for (const entry of column.split(" ")) {
    const [scheme, list] = entry.split(":") as [Scheme, string];
    const needs = list.split(",").filter(Boolean) as Capability[];
    if (scheme === "gamepad") input.gamepad = { needs };
    else if (scheme === "keyboard") input.keyboard = { needs };
    else input.touch = { needs, controls: "page" };
  }
  return input;
}

function expected(admission: Admission): string {
  if (admission.ok) return `ok ${admission.scheme}${admission.preferred ? "" : " fallback"}`;
  return "no " + Object.entries(admission.misses).map(([s, m]) => `${s}:${m!.join(",")}`).join(" ");
}

test("admission follows the shared fixtures", () => {
  const lines = readFileSync(join(import.meta.dirname, "admission.tsv"), "utf8").split("\n").filter(l => l && !l.startsWith("#"));
  assert.ok(lines.length >= 10);
  for (const line of lines) {
    const [input, caps, mode, want] = line.split("\t");
    const got = admit(parseInput(input), caps === "-" ? [] : caps.split(","), mode as Scheme);
    assert.equal(expected(got), want, line);
  }
});

test("a device offers the modes it has the input for", () => {
  assert.deepEqual(inputModes(["input.buttons", "input.touch"]), ["gamepad", "touch"]);
  assert.deepEqual(inputModes(["input.buttons", "input.analog.left"]), ["gamepad"]);
  assert.deepEqual(inputModes(["input.touch"]), ["touch"]);
  // A desktop: a keyboard and a mouse, and a controller when one is connected.
  assert.deepEqual(inputModes(["input.pointer", "input.text"]), ["keyboard"]);
  assert.deepEqual(inputModes(["input.pointer", "input.text", "input.buttons"]), ["gamepad", "keyboard"]);
  assert.deepEqual(inputModes(["input.text"]), []);
  assert.equal(inputMode(["input.pointer", "input.text", "input.buttons"], "keyboard"), "keyboard");
  // The controller comes first; a choice holds only where the device offers it.
  assert.equal(inputMode(["input.buttons", "input.touch"]), "gamepad");
  assert.equal(inputMode(["input.buttons", "input.touch"], "touch"), "touch");
  assert.equal(inputMode(["input.buttons"], "touch"), "gamepad");
  assert.equal(inputMode(["input.touch"], "gamepad"), "touch");
});

test("the page sees a coarse pointer by touch, or when its controller mapping plays its touch controls", () => {
  const manifests = new Map(loadCatalogManifests(join(import.meta.dirname, "..", "games")).map(m => [m.origin!.slug, m]));
  const snowball = manifests.get("snowball-showdown-aziya2emdfxl")!.input;
  const coast = manifests.get("neon-coast-z2eikiyl4tnx")!.input;
  assert.equal(pagePointer(coast, "gamepad"), "fine");
  assert.equal(pagePointer(coast, "touch"), "coarse");
  assert.equal(pagePointer(snowball, "gamepad"), "coarse");
  assert.equal(pagePointer(undefined, "gamepad"), "fine");
});

test("notices name what is missing", () => {
  const touchOnly: TitleInput = { touch: { needs: ["input.touch"], controls: "direct" } };
  assert.deepEqual(notice(admit(touchOnly, ["input.buttons", "input.analog.left"], "gamepad")),
    { badge: "Needs touch", detail: "Not available on this device · Needs a touchscreen" });
  assert.deepEqual(notice(admit(touchOnly, ["input.buttons", "input.touch"], "gamepad")),
    { badge: "Touch only", detail: "Plays by touch · This title has no controller support" });
  const twoSticks: TitleInput = { gamepad: { needs: ["input.buttons", "input.analog.left", "input.analog.right"] } };
  assert.equal(notice(admit(twoSticks, ["input.buttons"], "gamepad"))!.detail, "Not available on this device · Needs a controller with two sticks");
  assert.equal(notice(admit(twoSticks, ["input.touch"], "touch"))!.badge, "Needs controller");
  const either: TitleInput = { gamepad: { needs: ["input.buttons", "input.analog.right"] }, touch: { needs: ["input.touch"], controls: "page" } };
  assert.deepEqual(notice(admit(either, ["input.buttons"], "gamepad")),
    { badge: "Unavailable", detail: "Not available on this device · Needs a controller with a right stick or a touchscreen" });
  assert.equal(notice(admit(either, ["input.buttons", "input.analog.right", "input.touch"], "touch")), undefined);
  // A desktop page played on a desktop says nothing; on a phone it names both ways it could be played.
  const desktop: TitleInput = { gamepad: { needs: ["input.buttons"] }, keyboard: { needs: ["input.text", "input.pointer"] } };
  assert.equal(notice(admit(desktop, ["input.pointer", "input.text"], "keyboard")), undefined);
  assert.deepEqual(notice(admit(desktop, ["input.touch"], "touch")),
    { badge: "Unavailable", detail: "Not available on this device · Needs a controller or a keyboard and a mouse" });
  assert.deepEqual(notice(admit({ touch: { needs: ["input.touch"], controls: "page" } }, ["input.pointer", "input.text"], "keyboard")),
    { badge: "Needs touch", detail: "Not available on this device · Needs a touchscreen" });
  assert.deepEqual(notice(admit(desktop, ["input.touch", "input.text", "input.pointer"], "touch")),
    { badge: "Keyboard only", detail: "Plays with a keyboard and mouse · This title has no touch controls" });
  assert.deepEqual(notice(admit({ gamepad: { needs: ["input.buttons"] } }, ["input.buttons", "input.pointer", "input.text"], "keyboard")),
    { badge: "Controller only", detail: "Plays with the controller · This title has no keyboard controls" });
});

test("every shipped title declares valid input, except a local project", () => {
  for (const title of shippedTitles()) {
    if (title.local) { assert.equal(title.input, undefined, title.slug); continue; }
    assert.deepEqual(validateInput(title.input, title.slug), [], title.slug);
  }
  assert.deepEqual(validateInput({ gamepad: { needs: ["input.keyboard"] } }, "x"), ["x: gamepad needs unknown capability input.keyboard", "x: gamepad needs input.buttons"]);
  assert.deepEqual(validateInput({ touch: { needs: ["input.touch"] } }, "x"), ["x: touch.controls must be page or direct"]);
  assert.deepEqual(validateInput({}, "x"), ["x: input declares no scheme"]);
  assert.deepEqual(validateInput({ keyboard: { needs: ["input.buttons"] } }, "x"), ["x: keyboard needs input.text, input.pointer or both"]);
  assert.deepEqual(validateInput({ touch: { needs: ["input.touch.auxiliary"], controls: "direct" } }, "x"),
    ["x: touch needs input.touch.auxiliary without display.auxiliary"]);
});

test("controller needs follow from each threert.json manifest's bindings", () => {
  const { manifests } = readSources();
  assert.equal(manifests.length, 5);
  for (const manifest of manifests) {
    const slug = manifest.origin?.slug ?? manifest.id;
    const needs = manifest.input.gamepad?.needs ?? [];
    const c = manifest.controls;
    if (!c) continue;
    const isRelativeAim = c.aim === "relative" || (typeof c.aim === "object" && c.aim.mode === "touch-zone");
    if (isRelativeAim) assert.ok(needs.includes("input.analog.right"), slug + " aims with the right stick");
    if (c.stick === "pointer") {
      assert.ok(needs.includes("input.analog.left") || needs.includes("input.analog.right"), slug + " moves a cursor with a stick");
    }
    if (c.stick === "wasd" || c.stick === "arrows") {
      const b = c.bindings ?? {};
      assert.ok(b.up && b.down && b.left && b.right, slug + " repeats the stick on the D-pad");
    }
  }
});

test("the static matrix: what each reference device can play before anything is installed", () => {
  const titles = shippedTitles();
  const row = (device: string, mode: Scheme) => {
    const caps = devices().find(d => d.id === device)!.capabilities;
    return Object.fromEntries(titles.map(t => [t.slug, cell(admit(t.input, caps, mode))]));
  };
  // EdinburghRT (the GitHub source) plays by its page's touch controls or with a keyboard and a mouse: a handheld
  // in controller mode plays it by touch, a device with neither cannot.
  const edinburgh = "github.com/threert/EdinburghRT";
  for (const device of ["ayn-thor", "retroid-pocket-duo-lite", "touch-handheld", "controller-only"]) {
    for (const [slug, value] of Object.entries(row(device, "gamepad"))) {
      if (slug === edinburgh) continue;
      assert.match(value, slug === "open" ? /^\? gamepad/ : /^✓ gamepad$/, `${device} ${slug}`);
    }
  }
  assert.equal(row("retroid-pocket-duo-lite", "gamepad")[edinburgh], "✓ touch only");
  assert.equal(row("touch-handheld", "gamepad")[edinburgh], "✓ touch only");
  assert.equal(row("controller-only", "gamepad")[edinburgh], "✗ Needs a touchscreen or a keyboard and a mouse");
  for (const [slug, value] of Object.entries(row("phone", "touch"))) assert.match(value, slug === "open" ? /^\? touch/ : /^✓ touch$/, slug);
  // A D-pad alone cannot aim in Snowball.
  const remote = row("dpad-only", "gamepad");
  assert.equal(remote["neon-coast-z2eikiyl4tnx"], "✓ gamepad");
  assert.equal(row("phone", "touch")["neon-coast-z2eikiyl4tnx"], "✓ touch");
  assert.equal(remote["snowball-showdown-aziya2emdfxl"], "✗ Needs a controller with a right stick or a touchscreen or a keyboard and a mouse");
  assert.equal(remote["brick-siege"], "✓ gamepad");
  const downhill = "fall-line-x34scp663a2r";
  assert.match(remote[downhill], /^✗ Needs a controller with a left stick/);
  assert.equal(row("ayn-thor", "gamepad")[downhill], "✓ gamepad");
  assert.equal(row("ayn-thor", "touch")[downhill], "✓ touch");
  // The other clients: a desktop plays every title as the page was written, a phone by touch.
  for (const [slug, value] of Object.entries(row("desktop", "keyboard"))) assert.match(value, slug === "open" ? /^\? keyboard/ : /^✓ keyboard$/, slug);
  for (const [slug, value] of Object.entries(row("iphone", "touch"))) assert.match(value, slug === "open" ? /^\? touch/ : /^✓ touch$/, slug);
  for (const [slug, value] of Object.entries(row("iphone-controller", "gamepad")))
    assert.match(value, slug === "open" ? /^\? gamepad/ : slug === edinburgh ? /^✓ touch only$/ : /^✓ gamepad$/, slug);
});
