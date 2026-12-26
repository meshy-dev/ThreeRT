// What the game and the tool tell each other. Times are milliseconds since 1970, from one machine's clock.
import type { Ask, Reply } from "../asset/asks.ts";
import type { Place, Slider, Step } from "../asset/plan.ts";

/** File names are 64 hexadecimal digits, like every asset's: a prefix no hash will have, the page's number (a game can
 *  load its page again) and the message's. */
export const messageFile = (n: number, page: number) => "11fe".repeat(12) + (page >>> 0).toString(16).padStart(8, "0") + n.toString(16).padStart(8, "0");
/** Where the server of a page has its messages (editor/tool/page.ts). */
export const LINE = "/__live/";

/** An asset's list as the game should show it. */
export interface AssetState {
  key: string; steps: Step[]; sliders: Slider[]; undo: boolean; redo: boolean;
  /** The version in force, 0 for the source as it is. */
  version: number;
  /** The source file of a mesh that the game builds in code, in base64. */
  made?: string;
  /** The files that its steps take parts from, by name and in base64, as far as this page has not had them yet. */
  parts?: Record<string, string>;
}
/** What was clicked, for the description. */
export interface Clicked {
  part?: string; height: number; facing: "top" | "side" | "bottom"; size: [number, number, number];
  textured: boolean; animated: boolean; copy: string; copies: number;
  /** The game draws this many as one object, so they can only change together. */
  together?: number;
  /** What can move as one, where that is more than one thing: from the clicked mesh up, by the names of `Place.things`.
   *  `also`: how far the edits of other assets have taken it, such as of its other parts in a game that is built in code. */
  things?: { name: string; label: string; meshes: number; size: [number, number, number]; also?: { by: string; way: [number, number, number]; turn: number }[] }[];
}

export type ToGame =
  /** `problems`: edits that can't be read. */
  | { t: "hello"; assets: AssetState[]; problems?: string[]; test?: TestRun }
  /** The list has changed. `note` or `ask` names the request this answers. */
  | { t: "state"; state: AssetState; note?: number; said?: string; warnings?: string[]; cannot?: string; from?: string }
  | { t: "failed"; note?: number; message: string }
  | { t: "status"; note: number; text: string }
  /** The model needs something from the player before it can go on with this note. */
  | { t: "ask"; note: number; ask: Ask }
  | { t: "do"; id: number; act: string; [more: string]: unknown };

export type ToTool =
  /** A page of a desktop game starts, and waits for its first message. */
  | { t: "hello"; page: number }
  /** It has read this many messages, so their files can go. */
  | { t: "read"; count: number }
  | { t: "ready"; at: number }
  | { t: "picked"; key: string; copy: string; clicked: Clicked; at: number }
  | { t: "note"; note: number; key: string; text: string; place: Place; clicked: Clicked; clickAt: number; at: number }
  /** What the player has pointed at or chosen, or that they have given the note up. */
  | { t: "answer"; note: number; reply?: Reply; at: number }
  | { t: "set"; key: string; copy?: string; step: string; param: string; value: number; at: number }
  | { t: "undo" | "redo"; key: string; at: number }
  | { t: "made"; key: string; name: string; glb: string }
  /** The edit is on screen, or this version could not be shown. */
  | { t: "shown"; key: string; note?: number; received: number; applied: number; frame: number; build: number; stats?: object }
  | { t: "refused"; key: string; version: number; note?: number; message: string }
  | { t: "copies"; key: string; name: string; copies: { id: string; up: [number, number, number] }[] }
  | { t: "did"; id: number; result?: unknown; error?: string }
  | { t: "trace"; frames: unknown[] };

/** A run without a person: fixed steps, a fixed Math.random, and input at given frames. */
export interface TestRun {
  step?: number; seed?: number;
  /** Actions by game frame. `hold` keeps the game paused for that many real frames before the next action runs. */
  script?: { frame: number; act: string; [more: string]: unknown }[];
  /** Report the game's state (`globalThis.game.state()`) for this many frames. */
  trace?: number;
}
