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

export interface Guide {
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
  return game.guide?.hint || game.hint || "";
}

const buttons: Record<string, string> = {
  a: "A", b: "B", x: "X", y: "Y", l1: "LB", r1: "RB", l2: "LT", r2: "RT", start: "Start", select: "Select",
};

function humanAction(code: string): string {
  switch (code) {
    case "Mouse0": return "Primary action";
    case "Mouse2": return "Secondary drag";
    case "WheelUp": return "Zoom in";
    case "WheelDown": return "Zoom out";
    case "Escape": return "Pause or back";
    case "Enter": return "Start or confirm";
    case "Space": return "Action";
    default:
      return code.startsWith("Key") ? code.slice(3) + " key" : code;
  }
}

function deriveRowsFromControls(controls?: Record<string, string>): [string, string][] {
  if (!controls) return [];
  const rows: [string, string][] = [];
  if (controls.stick) {
    rows.push(["Left stick", controls.stick === "pointer" ? "Move pointer" : "Move / steer"]);
  }
  if (controls.aim) {
    rows.push(["Right stick", controls.aim === "relative" ? "Look / aim" : "Move pointer"]);
  }
  const grouped = new Map<string, string[]>();
  for (const [key, label] of Object.entries(buttons)) {
    const target = controls[key];
    if (!target) continue;
    const list = grouped.get(target) ?? [];
    list.push(label);
    grouped.set(target, list);
  }
  for (const [target, glyphs] of grouped) {
    rows.push([glyphs.join(" / "), humanAction(target)]);
  }
  return rows;
}

/** The Controls guide. Driven purely by `threert.json` `guide` and `controls` data with zero per-game switches. */
export function guideFor(game: Game, admission?: Admission, capabilities?: readonly string[]): Guide {
  const startText = game.guide?.start || game.start || "";
  const guide = controllerGuide(game, startText);
  if (!admission?.ok || admission.scheme !== "touch" || !game.input || game.roomRequired) return guide;
  const pad = !capabilities || capabilities.includes("input.buttons");
  return {
    title: "How to play",
    intro: byTouch(game) + "." + (pad && startText ? " With the controller: " + startText : ""),
    rows: [["Touch", byTouch(game)], ...(pad ? guide.rows : [])],
  };
}

function controllerGuide(game: Game, startText: string): Guide {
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

  const rows = game.guide?.rows?.length
    ? [...game.guide.rows]
    : deriveRowsFromControls(game.controls);

  return {
    title: "How to play",
    intro: startText || game.guide?.hint || game.hint || "Launch with A.",
    rows: rows.length ? rows : [["A", "Start"]],
  };
}
