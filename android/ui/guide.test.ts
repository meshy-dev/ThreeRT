import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readSources } from "../catalog/sources.ts";
import { description, guideFor, hint, lobby, qualityNames } from "./guide.ts";
import { Library, type Game, type Request } from "./library.ts";

const titles = readSources().hosted as unknown as (Game & { aliases?: string[] })[];
const title = (alias: string) => titles.find(g => g.slug === alias || g.aliases?.includes(alias))!;

test("shipped guides read declarative threert.json rows and fall back cleanly to derived bindings", () => {
  for (const game of titles) {
    if (game.roomRequired) continue;
    const { rows } = guideFor(game);
    assert.ok(rows.length >= 4 && rows.length <= 7, game.title);
    for (const [key, action] of rows) assert.ok(key && action, game.title);
  }
  const bull = title("bull");
  assert.ok(guideFor(bull).rows.some(([key, label]) => key === "Y" && /camera/i.test(label)));
  assert.ok(guideFor(title("snowball")).rows.some(([key, label]) => key === "Y" && /camera/i.test(label)));

  // A title without explicit guide.rows derives rows generically from its flat controls summary.
  const derived = guideFor({
    slug: "custom-game",
    title: "Custom",
    controls: { stick: "wasd", a: "Space", b: "Escape" },
  });
  assert.ok(derived.rows.some(([key]) => key === "Left stick"));
  assert.ok(derived.rows.some(([key]) => key === "A"));
});

test("external-lobby titles open in the browser without running a solo benchmark", () => {
  const room: Game = {
    slug: "sample-lobby",
    title: "Sample Lobby",
    roomRequired: true,
    pageUrl: "https://meshy.land/games/sample-lobby",
  };
  assert.equal(lobby(room), "meshy.land");
  assert.match(hint(room), /Two signed-in friends/);
  assert.match(guideFor(room).intro, /sign in/);
  assert.equal(lobby(title("derby")), undefined);
  const sent: Request[] = [];
  const library = new Library({ width: 720, height: 540, catalog: { provider: "Meshy Land", games: [room] } },
    request => sent.push(request));
  for (const code of ["y", "x", "a"]) library.event({ type: "button", down: true, code });
  assert.deepEqual(sent, [{ type: "launch", slug: room.slug, renderer: "native", quality: "auto",
    benchmark: false }]);
});

test("graphics choices describe tradeoffs without promising a frame rate", () => {
  assert.deepEqual(qualityNames, { auto: "Auto", quality: "Quality", performance: "Performance" });
  assert.match(description("auto"), /Recommended/);
  assert.match(description("quality"), /detail/);
  assert.match(description("performance"), /motion/);
  for (const q of ["auto", "quality", "performance"] as const)
    assert.doesNotMatch(qualityNames[q] + description(q), /\d|fps|fixed/i);
});
