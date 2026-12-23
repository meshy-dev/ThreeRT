// Input and launch contract shared by the Android Activity and the PocketJS guest.
import { admit, inputMode, notice, type Admission, type Scheme, type TitleInput } from "../catalog/capabilities.ts";
import type { ControlsSpec, CoverMotif, GuideSpec } from "../catalog/manifest.ts";

export interface Game {
  slug: string;
  title: string;
  shortTitle?: string;
  genre?: string;
  author?: string;
  hint?: string;
  controls?: Record<string, string>;
  controlSpec?: ControlsSpec;
  guide?: GuideSpec;
  coverMotif?: CoverMotif;
  pageUrl?: string;
  start?: string;
  badge?: string;
  players?: number;
  rank?: number;
  roomRequired?: boolean;
  multiplayer?: boolean;
  /** The id of the source that lists this title. */
  source?: string;
  /** How the title can be played and what that needs (android/INPUT.md). Absent for a local project. */
  input?: TitleInput;
}

/** The device's capability ids and the input mode in effect (Capabilities.java, Settings). */
export interface InputState { capabilities: string[]; mode: Scheme }

/** Where titles come from. ThreeRT is the player; Meshy Land is the default source. */
export interface Source {
  id: string;
  name: string;
  kind?: "included" | "local" | "github";
  /** The source a build ships with to fill the library on first launch (android/catalog/sources.json). */
  default?: boolean;
  url?: string;
  description?: string;
}
export const qualities = ["auto", "quality", "performance"] as const;
export type Quality = typeof qualities[number];

/** coverImages: each hosted title's cover as a data: URL, by slug (android/catalog/sources.ts). */
export interface Catalog { provider?: string; sources?: Source[]; coverImages?: Record<string, string>; games: Game[] }

export function restoreQuality(value: unknown): Quality {
  if (value === "quality" || value === "pace30" || value === "original") return "quality";
  if (value === "performance" || value === "pace60") return "performance";
  return "auto";
}

export interface Boot {
  width: number;
  height: number;
  catalog: Catalog;
  /** A second screen lists the titles; this screen then shows the selected one (see view.ts stage). */
  dual?: boolean;
  selected?: string;
  /** Titles whose cover the native game menu still needs (see art.ts cover). */
  covers?: string[];
  /** May include identifiers stored by older releases. */
  quality?: string;
  /** Absent outside the Activity (the desktop preview): a handheld with both. */
  input?: InputState;
}

export type ShellEvent =
  | { type: "button"; code: string; down: boolean }
  | { type: "touch"; id?: number; x: number; y: number; phase: "down" | "move" | "up" | "cancel" }
  | { type: "status"; busy: boolean; message: string }
  /** The menu wants the next cover (see index.ts). */
  | { type: "cover" }
  // From the second screen: pick a title or change a launch setting directly.
  | { type: "set"; selected?: number; quality?: Quality }
  /** A second screen came or went. */
  | { type: "layout"; dual: boolean }
  /** The shown sources changed: the titles to list, keeping the selection by slug when it is still listed. */
  | { type: "catalog"; catalog: Catalog; selected?: string; covers?: string[] }
  /** A controller came or went, or Settings changed the input mode. */
  | ({ type: "input" } & InputState);

export type Request =
  | { type: "launch"; slug: string; renderer: "native"; quality: Quality; benchmark: boolean }
  | { type: "exit" }
  /** Open the native menu: Sources and Settings beside a single screen's library. */
  | { type: "menu" }
  | Focus;

/** What the second screen mirrors. Posted whenever it changes. */
export interface Focus {
  type: "focus";
  index: number;
  slug: string;
  quality: Quality;
  busy: boolean;
  message: string;
  guide: boolean;
}

export const columns = 4;
export const pageSize = 2 * columns;

export interface Box { x: number; y: number; w: number; h: number }

// Dispatch touches against exactly the boxes drawn by the guest. Each card can
// receive focus independently; a second tap or the Play button opens it.
export interface Target extends Box { action: string | number }

export class Library {
  games: Game[];
  selected: number;
  guide = false;
  /** The second screen holds the list. Directions step through it one title at a time. */
  dual: boolean;
  quality: Quality;
  busy = false;
  message = "";
  targets: Target[] = [];
  dirty = true;
  capabilities: string[];
  mode: Scheme;
  private pressed: Target | undefined;
  private pointer = 0;
  private post: (request: Request) => void;

  constructor(boot: Boot, post: (request: Request) => void) {
    this.games = boot.catalog.games;
    this.dual = !!boot.dual;
    this.selected = Math.max(0, this.games.findIndex(game => game.slug === boot.selected));
    this.quality = restoreQuality(boot.quality);
    this.capabilities = boot.input?.capabilities ?? ["input.buttons", "input.analog.left", "input.analog.right", "input.touch"];
    this.mode = inputMode(this.capabilities, boot.input?.mode);
    this.post = post;
  }

  get page() { return Math.floor(this.selected / pageSize); }
  get game() { return this.games[this.selected]; }
  get canBenchmark() { return !!this.game && !this.game.roomRequired && this.game.slug !== "open" && this.game.source !== "github" && this.playable; }
  /** Whether this device can play a title, and how. */
  admission(game = this.game): Admission | undefined { return game && admit(game.input, this.capabilities, this.mode); }
  get playable() { return this.admission()?.ok !== false; }
  /** The badge and sentence for a title this device cannot play, or plays another way. */
  notice(game = this.game) { const a = this.admission(game); return a && notice(a); }
  get touch() { return this.mode === "touch"; }

  focus(): Focus {
    return { type: "focus", index: this.selected, slug: this.game?.slug ?? "", quality: this.quality,
      busy: this.busy, message: this.message, guide: this.guide };
  }

  event(e: ShellEvent): void {
    if (e.type === "input") {
      this.capabilities = e.capabilities;
      this.mode = inputMode(e.capabilities, e.mode);
      if (this.message && !this.busy) this.message = "";
      this.dirty = true;
      return;
    }
    if (e.type === "layout") {
      this.dual = e.dual;
      this.guide = false;
      this.pressed = undefined;
      this.dirty = true;
      return;
    }
    if (e.type === "catalog") {
      const slug = e.selected ?? this.game?.slug;
      this.games = e.catalog.games;
      this.selected = Math.max(0, this.games.findIndex(game => game.slug === slug));
      this.pressed = undefined;
      this.dirty = true;
      return;
    }
    if (e.type === "set") {
      if (this.busy) return;
      if (Number.isInteger(e.selected) && e.selected! >= 0 && e.selected! < this.games.length) {
        this.selected = e.selected!;
        this.message = "";
      }
      if (e.quality && qualities.includes(e.quality)) this.quality = e.quality;
      this.pressed = undefined;
      this.dirty = true;
      return;
    }
    if (e.type === "status") {
      this.pressed = undefined;
      this.message = e.message;
      this.busy = e.busy;
      this.dirty = true;
    } else if (e.type === "button" && e.down) {
      this.pressed = undefined;
      this.command(e.code);
    } else if (e.type === "touch") {
      const target = this.targets.find(t => e.x >= t.x && e.x < t.x + t.w && e.y >= t.y && e.y < t.y + t.h);
      const current = this.pressed;
      if (e.phase === "down") {
        // A second finger cancels the gesture. Its release must never launch
        // a game on a tile pressed by the first finger.
        this.pressed = current ? undefined : target;
        this.pointer = e.id ?? 0;
      } else if (e.phase === "cancel" || (e.id ?? 0) !== this.pointer) {
        this.pressed = undefined;
        return;
      } else if (e.phase !== "move" || target !== current) this.pressed = undefined;
      if (e.phase === "up" && target && current === target) this.command(target.action);
    }
  }

  private command(action: string | number) {
    if (this.busy) return;
    this.dirty = true;
    if (action === "menu") {
      this.post({ type: "menu" });
      return;
    }
    if (action === "b" || action === "back") {
      if (this.message) this.message = "";
      else if (this.guide) this.guide = false;
      else this.post({ type: "exit" });
      return;
    }
    this.message = "";
    const n = this.games.length;
    if (typeof action === "number") {
      if (this.guide) return;
      if (action !== this.selected) {
        this.selected = action;
        return;
      }
      action = "a";
    }
    if (this.dual && (action === "up" || action === "down" || action === "left" || action === "right")) {
      // The second screen's list normally takes these (Menu.libraryStep). If one
      // arrives here, step through the same order the list shows.
      if (n) this.selected = Math.max(0, Math.min(n - 1, this.selected + (action === "up" || action === "left" ? -1 : 1)));
      return;
    }
    switch (action) {
      case "left":
      case "right":
        if (n) this.selected = (this.selected + (action === "left" ? n - 1 : 1)) % n;
        break;
      case "up":
      case "down": {
        if (!n) break;
        const rows = Math.ceil(n / columns);
        const row = (Math.floor(this.selected / columns) + (action === "up" ? rows - 1 : 1)) % rows;
        this.selected = Math.min(n - 1, row * columns + this.selected % columns);
        break;
      }
      case "x":
        // On a dual-screen handheld the selected title's controls are always in view.
        if (this.game && !this.dual) this.guide = !this.guide;
        break;
      case "select":
        this.quality = qualities[(qualities.indexOf(this.quality) + 1) % qualities.length];
        break;
      case "auto":
      case "quality":
      case "performance":
        if (this.guide) this.quality = action;
        break;
      case "l1":
      case "r1":
      case "next":
      case "prev": {
        if (this.dual) break;
        const count = Math.ceil(n / pageSize);
        if (count > 1) this.selected = ((this.page + (action === "next" || action === "r1" ? 1 : count - 1)) % count) * pageSize;
        break;
      }
      case "a":
      case "start":
      case "y":
        if (!this.game) break;
        // The framework, not the title, says when this device cannot play it.
        if (!this.playable) {
          this.message = this.notice()!.detail;
          break;
        }
        if (action === "y" && !this.canBenchmark) {
          this.message = this.game.roomRequired ? "No solo benchmark · This title needs two players"
            : "No benchmark available for local files";
          break;
        }
        this.guide = false;
        this.busy = true;
        this.message = "Opening " + this.game.title + "…";
        this.post({ type: "launch", slug: this.game.slug, renderer: "native", quality: this.quality,
          benchmark: action === "y" });
        break;
    }
  }
}
