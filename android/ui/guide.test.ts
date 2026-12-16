import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { description, guideFor, hint, lobby, qualityNames } from "./guide.ts";
import { Library, type Game, type Request } from "./library.ts";

const catalog: { games: Game[]; supplemental: Game[]; pinned: Game[] } = JSON.parse(
  readFileSync(new URL("../catalog/land.json", import.meta.url), "utf8"),
);
const titles = [...catalog.games, catalog.supplemental[0], ...catalog.pinned];
const title = (trial: string) => titles.find(game => game.trial === trial)!;

test("the shipped guides fit six rows and resolve camera bindings from the game map", () => {
  for (const game of titles) {
    const { rows } = guideFor(game);
    assert.ok(rows.length >= 4 && rows.length <= 6, game.title);
    for (const [key, action] of rows) assert.ok(key && action, game.title);
  }
  const bull = title("bull");
  assert.ok(guideFor(bull).rows.some(([key, label]) => key === "Y" && label.includes("camera")));
  assert.ok(guideFor(title("snowball")).rows.some(([key, label]) => key === "Y" && label.includes("camera")));
  const remapped = { ...bull, controls: { ...bull.controls, y: "KeyB", x: "KeyV" } };
  assert.ok(guideFor(remapped).rows.some(([key, label]) => key === "X" && label.includes("camera")));
});

test("Neon uses the official external page for its catalog slug and requires two signed-in players", () => {
  const room = title("room");
  assert.equal(room.pageUrl, "https://meshy.land/games/" + room.slug);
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
