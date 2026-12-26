// The panel over the paused game: what is selected, the note, its sliders, undo.
//
// It is ordinary light DOM, because the overlay copies plain elements only. Every style is written on the element, so
// the game's own CSS can't reach it. Its listeners are InputGate's: the panel gets events passed in.
import type { Slider } from "../asset/plan.ts";

export interface ShownSlider extends Slider { min: number; max: number; by: number; value: number; unit: string }
export interface Row { id: number; /** What a message that answers no note is about. */ kind?: string; text: string; status: string; bad?: boolean; busy?: boolean }
export interface PanelState {
  paused: boolean;
  /** What is selected, or why nothing is. */
  title?: string; detail?: string; error?: string;
  copies: number; all: boolean; editable: boolean;
  /** So many are drawn as one. */
  together?: number;
  rows: Row[]; sliders: ShownSlider[]; undo: boolean; redo: boolean;
  mark?: { x: number; y: number };
  /** The player has left the place of the game's camera. */
  away?: boolean;
  /** What the model needs to know before it can go on, about which note. `why`: what was wrong with the last answer. */
  ask?: { text: string; about: string; say: string; options: string[]; why?: string };
  /** The text field is for a note about what is selected, not for the answer to the question. */
  writing?: boolean;
  /** Questions that the player has set aside. */
  later?: { note: number; text: string; about: string }[];
  /** The place the player has pointed out. */
  flag?: { x: number; y: number };
}
export interface PanelHost {
  toggle(): void; submit(text: string): void; scope(all: boolean): void;
  slide(step: string, param: string, value: number, done: boolean): void; undo(): void; redo(): void; home(): void;
  /** One of the options of a question, or none: the note is given up. */
  answer(choice?: string): void;
  /** Sets the question aside, or takes up the one of a note again. */
  later(): void; take(note: number): void;
}

const ID = "threert-live-edit";
const TEXT = "font:13px/1.4 system-ui,sans-serif;color:#f3f1ec;";
const BUTTON = "all:initial;" + TEXT + "display:inline-block;box-sizing:border-box;padding:6px 10px;border-radius:7px;background:#3a3d44;cursor:pointer;margin:0 6px 0 0;";
const NOTE = "What should change?";
const escape = (s: unknown) => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export class Panel {
  readonly root: HTMLElement;
  private readonly host: PanelHost;
  private readonly badge: HTMLElement;
  private readonly box: HTMLElement;
  private readonly dot: HTMLElement;
  private readonly flag: HTMLElement;
  private readonly areas = new Map<string, HTMLElement>();
  private input!: HTMLInputElement;
  private button!: HTMLButtonElement;
  private drawn = new Map<string, string>();
  private shy = false;
  private asked = "Pause and edit";
  private words = { hint: NOTE, send: "Apply" };

  constructor(host: PanelHost) {
    this.host = host;
    const make = (style: string, parent?: HTMLElement) => {
      const el = document.createElement("div");
      el.setAttribute("style", "all:initial;" + TEXT + style);
      parent?.appendChild(el);
      return el;
    };
    this.root = make("position:fixed;left:0;top:0;width:0;height:0;z-index:2147483000;");
    this.root.id = ID;
    this.badge = make("position:fixed;right:14px;top:14px;transition:opacity .3s;", this.root);
    this.badge.innerHTML = `<button data-act="toggle" style="${BUTTON}background:rgba(24,26,30,.72);margin:0;"><span data-words="">Pause and edit</span> &nbsp;<b style="opacity:.6">\`</b></button>`;
    this.box = make("position:fixed;right:14px;top:14px;width:316px;max-height:calc(100vh - 28px);overflow-y:auto;box-sizing:border-box;padding:14px;border-radius:12px;background:rgba(24,26,30,.94);display:none;", this.root);
    this.dot = make("position:fixed;width:14px;height:14px;margin:-9px 0 0 -9px;border-radius:50%;border:2px solid #ffd166;box-shadow:0 0 0 1px #0008;pointer-events:none;display:none;", this.root);
    this.flag = make("position:fixed;width:18px;height:18px;margin:-11px 0 0 -11px;border-radius:50%;border:2px solid #7fd4ff;box-shadow:0 0 0 1px #0008,inset 0 0 0 5px #7fd4ff66;pointer-events:none;display:none;", this.root);
    for (const name of ["head", "ask", "later", "look", "target", "scope", "note", "rows", "sliders", "foot"]) this.areas.set(name, make("display:block;", this.box));
    this.write("head", `<div style="${TEXT}display:flex;justify-content:space-between;align-items:center;margin:0 0 8px;"><b style="font-size:15px">Paused</b>` +
      `<button data-act="toggle" style="${BUTTON}background:#2f7d5b;margin:0;">Resume &nbsp;<b style="opacity:.6">\`</b></button></div>`);
    this.freshInput();
    // A script in the page's head runs before there is a body. The next frame puts the panel there.
    document.body?.appendChild(this.root);
  }

  /** The overlay does not pass a cleared value on to the real text field, so a sent note gets a new field. */
  freshInput() {
    const area = this.areas.get("note")!;
    area.innerHTML = "";
    const line = document.createElement("div");
    line.setAttribute("style", "display:flex;margin:8px 0;");
    this.input = document.createElement("input");
    this.input.type = "text";
    this.input.placeholder = this.words.hint;
    this.input.setAttribute("data-act", "note");
    this.input.setAttribute("style", "all:initial;" + TEXT + "flex:1;min-width:0;box-sizing:border-box;padding:7px 9px;border-radius:7px;background:#0f1013;border:1px solid #4a4e57;");
    const send = this.button = document.createElement("button");
    send.setAttribute("data-act", "send");
    send.setAttribute("style", BUTTON + "background:#3767b8;margin:0 0 0 6px;");
    send.textContent = this.words.send;
    line.appendChild(this.input);
    line.appendChild(send);
    area.appendChild(line);
  }

  focusNote() { this.input.focus(); }
  blurNote() { this.input.blur(); }

  /** The pause button gets out of the way of what the game shows in that corner, until the mouse moves again. */
  hide(shy: boolean) {
    if (shy === this.shy) return;
    this.shy = shy;
    Object.assign(this.badge.style, { opacity: shy ? "0" : "1", pointerEvents: shy ? "none" : "auto" });
  }

  /** The keys go to the text field. */
  get held() { return document.activeElement === this.input; }

  /** A note has been begun. */
  get typing() { return !!this.input.value; }

  private write(name: string, html: string) {
    if (this.drawn.get(name) === html) return;
    this.drawn.set(name, html);
    this.areas.get(name)!.innerHTML = html;
  }

  draw(s: PanelState) {
    this.badge.style.display = s.paused ? "none" : "block";
    this.box.style.display = s.paused ? "block" : "none";
    this.dot.style.display = s.paused && s.mark ? "block" : "none";
    if (s.mark) { this.dot.style.left = Math.round(s.mark.x) + "px"; this.dot.style.top = Math.round(s.mark.y) + "px"; }
    this.flag.style.display = s.paused && s.flag ? "block" : "none";
    if (s.flag) { this.flag.style.left = Math.round(s.flag.x) + "px"; this.flag.style.top = Math.round(s.flag.y) + "px"; }
    const { ask } = s, about = (q: { text: string; about: string }) => `<span style="opacity:.7">${escape(q.about)}${q.text ? `: “${escape(q.text)}”` : ""}</span>`;
    this.write("ask", ask ? `<div style="${TEXT}margin:0 0 8px;padding:9px 10px;border-radius:7px;background:#17394d;">${about(ask)}<br><b>${escape(ask.say)}</b>` +
      (ask.why ? `<div style="${TEXT}color:#ffb4a2;margin:4px 0 0;">${escape(ask.why)}</div>` : "") +
      `<div style="${TEXT}margin:8px 0 0;">${ask.options.map(o => `<button data-act="choose" data-choice="${escape(o)}" style="${BUTTON}background:#3767b8;margin:0 6px 6px 0;">${escape(o)}</button>`).join("")}<button data-act="later" style="${BUTTON}">Later</button><button data-act="never" style="${BUTTON}">Never mind</button></div></div>` : "");
    this.write("later", (s.later ?? []).map(q => `<div style="${TEXT}margin:0 0 8px;padding:6px 10px;border-radius:7px;background:#17394d;display:flex;justify-content:space-between;align-items:center;">${about(q)}<button data-act="take" data-note="${q.note}" style="${BUTTON}margin:0 0 0 8px;">Answer</button></div>`).join(""));
    const line = ask ? `Answer: ${ask.say.length > 60 ? ask.say.slice(0, 58) + "…" : ask.say}` : "Pause and edit";
    if (this.asked !== line) { this.asked = line; this.badge.querySelector("[data-words]")!.textContent = line; }
    const answers = !!ask && !s.writing, words = answers ? { hint: "Or say it in your own words", send: "Answer" } : { hint: NOTE, send: "Apply" };
    if (words.hint !== this.words.hint) { this.words = words; this.input.placeholder = words.hint; this.button.textContent = words.send; }
    this.write("look", s.away ? `<div style="${TEXT}margin:0 0 8px;"><button data-act="home" style="${BUTTON}">Back to the game's view</button></div>`
      : `<div style="${TEXT}margin:0 0 8px;font-size:12px;opacity:.6;">Drag to look around, scroll to come closer, Shift-drag to move sideways.</div>`);
    this.write("target", ask && !s.error && !s.title ? "" : s.error ? `<div style="${TEXT}color:#ffb4a2;">${escape(s.error)}</div>`
      : s.title ? `<div style="${TEXT}"><b>${escape(s.title)}</b><br><span style="opacity:.7">${escape(s.detail ?? "")}</span></div>`
      : `<div style="${TEXT}opacity:.8;">Click an object in the game.</div>`);
    const choice = (all: boolean, text: string) => `<button data-act="${all ? "all" : "one"}" style="${BUTTON}${s.all === all ? "background:#7a5b16;" : ""}">${text}</button>`;
    this.write("scope", answers ? "" : (s.editable && s.copies > 1 ? `<div style="${TEXT}margin:8px 0 0;">Change ${choice(false, "only this one")}${choice(true, `all ${s.copies} copies`)}</div>` : "")
      + (s.editable && s.together ? `<div style="${TEXT}margin:8px 0 0;opacity:.8;">The game draws ${s.together} of these as one, so all of them change.</div>` : ""));
    this.areas.get("note")!.style.display = s.editable || ask ? "block" : "none";
    this.write("rows", s.rows.slice(-4).map(r => `<div style="${TEXT}margin:6px 0;padding:6px 8px;border-radius:7px;background:#0f1013;">` +
      `${r.text ? `“${escape(r.text)}”<br>` : ""}<span style="color:${r.bad ? "#ffb4a2" : r.busy ? "#ffd166" : "#9fd8b8"}">${escape(r.status)}</span></div>`).join(""));
    // A slider that is being dragged must stay the same element, so its value is left out of the comparison.
    const same = JSON.stringify(s.sliders.map(({ value, ...rest }) => rest)), area = this.areas.get("sliders")!;
    if (this.drawn.get("sliders") !== same) {
      this.drawn.set("sliders", same);
      area.innerHTML = s.sliders.map(r => `<div style="${TEXT}margin:8px 0;"><div style="${TEXT}display:flex;justify-content:space-between;"><span>${escape(r.label)}</span>` +
        `<span data-value="" style="opacity:.7">${escape(r.value)}</span></div>` +
        `<input type="range" data-act="slide" data-step="${escape(r.step)}" data-param="${escape(r.param)}" min="${r.min}" max="${r.max}" step="${r.by}" value="${escape(r.value)}" style="width:100%;margin:2px 0;"></div>`).join("");
    } else for (const [i, r] of s.sliders.entries()) {
      const text = area.querySelectorAll("[data-value]")[i], field = area.querySelectorAll<HTMLInputElement>("input")[i];
      if (text && text.textContent !== String(r.value)) text.textContent = String(r.value);
      if (field && Number(field.value) !== r.value) field.value = String(r.value);
    }
    const button = (act: string, on: boolean, text: string) => `<button data-act="${act}" style="${BUTTON}${on ? "" : "opacity:.35;"}">${text}</button>`;
    this.write("foot", s.undo || s.redo ? `<div style="${TEXT}margin:10px 0 0;">${button("undo", s.undo, "Undo")}${button("redo", s.redo, "Redo")}</div>` : "");
  }

  /** An event on the panel, from InputGate. */
  handle(e: Event) {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>("[data-act]"), act = el?.getAttribute("data-act");
    if (!el || !act) return;
    if (act === "note") {
      const key = e as KeyboardEvent;
      if (e.type === "keydown" && key.key === "Enter" && !key.isComposing) this.send();
      return;
    }
    if (act === "slide") {
      if (e.type !== "input" && e.type !== "change") return;
      this.host.slide(el.getAttribute("data-step")!, el.getAttribute("data-param")!, Number((el as HTMLInputElement).value), e.type === "change");
      return;
    }
    if (e.type !== "click") return;
    if (act === "send") this.send();
    else if (act === "all" || act === "one") this.host.scope(act === "all");
    else if (act === "toggle") this.host.toggle();
    else if (act === "undo") this.host.undo();
    else if (act === "redo") this.host.redo();
    else if (act === "home") this.host.home();
    else if (act === "choose") this.host.answer(el.getAttribute("data-choice")!);
    else if (act === "never") this.host.answer();
    else if (act === "later") this.host.later();
    else if (act === "take") this.host.take(Number(el.getAttribute("data-note")));
  }

  /** For tests: writes into the field as a person would, and sends it or not; presses a button. */
  type(text: string, send = true) { this.input.value = text; if (send) this.send(); }
  press(act: string, more = "") { const target = this.root.querySelector(`[data-act="${act}"]${more}`); if (!target) throw new Error(`The panel has no button ${act}`); this.handle({ type: "click", target } as unknown as Event); }

  private send() {
    const text = this.input.value.trim();
    if (!text) return;
    this.freshInput();
    this.focusNote();
    this.host.submit(text);
  }
}
