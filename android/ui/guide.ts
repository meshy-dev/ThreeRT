import type { Admission } from "../catalog/capabilities.ts";
import type { Game, Quality } from "./library.ts";

export const qualityNames: Record<Quality, string> = { auto: "Auto", quality: "Quality", performance: "Performance" };

export function description(quality: Quality) {
  switch (quality) {
    case "auto": return "Recommended\nAdapts to the game";
    case "quality": return "More visual detail\nSharper scenery";
    case "performance": return "Smoother motion\nLess scenery detail";
  }
}

interface Guide {
  title: string;
  intro: string;
  rows: [string, string][];
}

// The launcher names the official destination. Android opens the URL from
// its own catalog for the selected slug, never a URL supplied by a guest.
export function lobby(game: Game): string | undefined {
  if (!game.roomRequired || !game.pageUrl) return;
  return /^https:\/\/([a-z0-9.-]+)\//i.exec(game.pageUrl)?.[1];
}

/** How a title plays by touch, from its `input.touch.controls` (android/INPUT.md). */
function byTouch(game: Game) {
  return game.input?.touch?.controls === "direct" ? "Tap and drag in the scene" : "Use the on-screen controls";
}

/** The footer line for a title: by touch when it will be played by touch, otherwise its controller hint. */
export function hint(game: Game, admission?: Admission) {
  const host = lobby(game);
  if (host) return "Two signed-in friends required · Opens " + host + " in your browser";
  if (admission?.ok && admission.scheme === "touch" && game.input) return "Plays by touch · " + byTouch(game);
  return game.hint || "";
}

const buttons: Record<string, string> = {
  a: "A", b: "B", x: "X", y: "Y", l1: "LB", r1: "RB", l2: "LT", r2: "RT", start: "Start",
};

/** The Controls guide. By touch it leads with the touch controls, then the
 * controller's buttons when there is a controller: it keeps working. */
export function guideFor(game: Game, admission?: Admission, capabilities?: readonly string[]): Guide {
  const guide = controllerGuide(game);
  if (!admission?.ok || admission.scheme !== "touch" || !game.input || game.roomRequired) return guide;
  const pad = !capabilities || capabilities.includes("input.buttons");
  return {
    title: "How to play",
    intro: byTouch(game) + "." + (pad && game.start ? " With the controller: " + game.start : ""),
    rows: [["Touch", byTouch(game)], ...(pad ? guide.rows : [])],
  };
}

function controllerGuide(game: Game): Guide {
  if (game.roomRequired) return {
    title: "Official lobby",
    intro: "Both players must sign in. The browser handles graphics for this external game.",
    rows: [
      ["A", "Open " + (lobby(game) || "the official game page")],
      ["Players", "Two signed-in friends"],
      ["Host", "Create a room"],
      ["Friend", "Follow the invite link"],
      ["Solo", "No solo benchmark"],
    ],
  };
  if (game.slug === "open") return {
    title: "Local projects",
    intro: "Choose a self-contained JavaScript file. The project defines its own controls and graphics settings.",
    rows: [
      ["A", "Browse Android Files"],
      ["File type", "Bundled .js scene"],
      ["Input", "Defined by the project"],
      ["Back", "Return to the library"],
    ],
  };
  if (game.slug === "showcase") return {
    title: "Orbit Foundry",
    intro: "This offline scene pairs three.js with PocketJS controls. Tap a button or use the gamepad.",
    rows: [
      ["Left stick", "Orbit the scene"],
      ["D-pad", "Turn left or right"],
      ["Drag", "Rotate the camera"],
      ["A", "Flip the key light"],
      ["X", "Pause or resume motion"],
      ["Y in library", "Test without the controls"],
    ],
  };

  const controls = game.controls || {};
  const rows: Guide["rows"] = [];
  const add = (key: string, action: string) => { if (key) rows.push([key, action]); };
  // Resolve action aliases from the shipped gamepad map. A title may expose
  // the same action on a shoulder button, trigger and face button.
  const bound = (action: string) => Object.keys(buttons)
    .filter(b => controls[b] === action).map(b => buttons[b]).join(" / ");
  const stick = controls.stick ? "Left stick" : "";
  const aim = controls.aim ? "Right stick" : "";
  switch (game.trial) {
    case "coast":
      add(bound("Enter"), "Start race");
      add(stick, "Steer");
      add(bound("KeyW") + " / " + bound("KeyS"), "Accelerate / brake");
      add(bound("Space"), "Handbrake drift");
      add(bound("ShiftLeft"), "Nitro");
      add(bound("Escape"), "Pause or return");
      break;
    case "derby":
      add(bound("Space"), "Start, boost or resume");
      add(stick, "Steer");
      add(bound("KeyW"), "Accelerate");
      add(bound("KeyS"), "Brake");
      if (bound("PrevCar") && bound("NextCar")) add(bound("PrevCar") + " / " + bound("NextCar"), "Browse cars");
      add(bound("Escape"), "Pause");
      break;
    case "snowball":
      add(bound("Space"), "Start or break ice");
      add(stick, "Move");
      add(aim, "Aim");
      add(bound("KeyJ"), "Hold to pack, release to throw");
      add(bound("KeyV"), "Switch camera");
      add(bound("Escape"), "Pause");
      break;
    case "anatomy":
      add(bound("Space"), "Play the sequence");
      if (controls.left && controls.right) add("D-pad", "Step through the model");
      add(bound("KeyL"), "Toggle labels");
      if (controls.r2 === "Mouse0" && aim) add("RT + right stick", "Orbit");
      if (controls.l2 === "Mouse2" && aim) add("LT + right stick", "Pan");
      if (bound("WheelDown") && bound("WheelUp")) add(bound("WheelDown") + " / " + bound("WheelUp"), "Zoom out / in");
      break;
    case "bull":
      add(bound("Space"), "Open gate or close results");
      add(stick, "Follow the rope hand");
      if (controls.left && controls.right) add("D-pad", "Balance in four directions");
      add(bound("KeyV"), "Change camera");
      break;
  }
  if (!rows.length) {
    for (const line of game.hint?.split(/\s*·\s*/) || []) rows.push(["", line]);
  }
  return { title: "How to play", intro: game.start || "Press A to get started.", rows };
}
