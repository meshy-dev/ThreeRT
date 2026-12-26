// The tool inside the running game: pause, pick, note, edit, resume. The builder puts it in front of the game's own
// entry (editor/tool/build.ts), so the game needs no change and a normal build has none of this.
import * as THREE from "three/webgpu";
import { ASKS, type Reply } from "../asset/asks.ts";
import { partFacts } from "../asset/describe.ts";
import { applies, evaluate, type Step } from "../asset/plan.ts";
import { OPERATIONS, type NumberParam } from "../asset/ops.ts";
import { addParts } from "../asset/parts.ts";
import { Answers, movable, plainLook, sightOf, type Open, type Subject } from "./answer.ts";
import { Clock, reachWorkers, realNow, seeded } from "./clock.ts";
import { Driver } from "./drive.ts";
import { InputGate } from "./input.ts";
import { Link } from "./link.ts";
import { Look } from "./look.ts";
import { fromBase64 } from "./made.ts";
import type { AssetState, ToGame } from "./messages.ts";
import { tooOld } from "./older.ts";
import { Panel, type Row, type ShownSlider } from "./panel.ts";
import { Colliders } from "./physics.ts";
import { Picker, inScene, type Picked } from "./pick.ts";
import { Placer } from "./place.ts";
import { Stage } from "./stage.ts";
import { Swapper } from "./swap.ts";
import { Tracker, fileIn, partId, type Asset, type Copy, type Site } from "./track.ts";

const startedAt = Reflect.get(globalThis, "Date").now() - realNow();
/** Milliseconds since 1970 with fractions, so the game's and the tool's times can be compared. */
export const epoch = () => startedAt + realNow();

/** How long, in ms, copies with looks of their own may keep a picture of the paused game back. The rest get their turn in
 *  the pictures after it, the clicked one always first. */
const SOON = 40;
/** Nobody answers a question sooner than this after it has come up, or clicks twice by intention, in milliseconds. */
const SOONEST = 400;
/** So long after a question has come up, in milliseconds, a first letter can still be the note that the player had in mind. */
const MEANT = 1000;
/** How long the mouse is still before the pause button goes, in milliseconds. */
const STILL = 3000;

interface Waiting { key: string; note?: number; received: number; applied: number; build: number; draws: number; tries: number; started?: number }

const same = (a: Picked, b: Picked) => a.copy === b.copy && a.nth === b.nth;

/** What takes a clicked place along: its mesh, the one of many instances, or the bones that carry the surface. */
function carrierOf({ mesh, nth }: Picked): THREE.Matrix4 {
  const bone = (mesh as THREE.SkinnedMesh).isSkinnedMesh ? (mesh as THREE.SkinnedMesh).skeleton?.bones[0] : undefined, o = bone ?? mesh, own = new THREE.Matrix4();
  o.updateWorldMatrix(true, false);
  if (nth !== undefined) (mesh as THREE.InstancedMesh).getMatrixAt(nth, own);
  return own.premultiply(o.matrixWorld);
}

export class LiveEdit {
  readonly clock = new Clock();
  readonly tracker = new Tracker();
  readonly swapper = new Swapper(this.tracker);
  readonly colliders = new Colliders(g => this.tracker.original(g));
  readonly placer = new Placer(this.tracker, this.colliders);
  readonly stage = new Stage(this.clock);
  readonly link = new Link();
  readonly picker = new Picker(this.tracker, this.swapper);
  readonly look = new Look(this.stage, { under: (x, y) => this.tracker.silently(() => this.picker.under(this.stage.views(), x, y)), click: (x, y, began) => this.click(x, y, began), begun: () => { if (!this.panel.typing) this.panel.blurNote(); }, moved: () => this.moved() });
  readonly answers = new Answers(this.tracker, this.picker, this.placer, mesh => this.looks(mesh));
  readonly states = new Map<string, AssetState>();
  readonly rows: Row[] = [];
  input!: InputGate;
  panel!: Panel;
  selected?: Picked;
  private all = false;
  private error?: string;
  private mark?: { x: number; y: number };
  /** The clicked place on its mesh, if it is where the main view shows it. The mark stays on it. */
  private spot?: { on: Picked; at: THREE.Vector3 };
  /** The place that the player has pointed out for a note that is being worked on. */
  private flag?: { note: number; at: THREE.Vector3 };
  /** What the last notes are about. */
  private readonly about = new Map<number, Subject>();
  /** The question that the player sees, and since when. `typed`: the text field is still the selected object's, and
   *  `begun`: there has been a letter in it. */
  private up?: { open: Open; since: number; typed: boolean; begun: boolean };
  /** What was wrong with the last answer to a question. */
  private why?: string;
  /** The click that has answered the last one. */
  private answered?: { x: number; y: number; at: number };
  /** When a button of a question was last pressed. */
  private pressed = -Infinity;
  private leaving = false;
  private pickedAt = 0;
  private notes = 0;
  private waiting: Waiting[] = [];
  private slide?: { key: string; copy?: string; step: string; param: string; value: number; done: boolean; at: number };
  /** `set` messages the tool has not confirmed yet. Its older answers must not undo a newer drag. */
  private readonly unconfirmed = new Map<string, number>();
  private followed = 0;
  private driver?: Driver;
  /** How long slider changes took to reach the screen, in ms, and where the time went. */
  readonly slides: number[] = [];
  readonly slideStages: { wait: number; build: number; show: number; draw: number; frames: number }[] = [];

  /** `physics`: the physics libraries the game uses. `site`: a page's own, where the game's files are. */
  start({ physics = [], site }: { physics?: unknown[]; site?: Site } = {}) {
    const { clock, tracker, link } = this;
    if (site) tracker.pathOf = fileIn(site);
    tracker.chances = () => clock.chances;
    tracker.install(Tracker.listen());
    tracker.onLoaded = m => this.swapper.prepare(m);
    // Also one that the game makes around the edited shape of another.
    tracker.onCopy = c => { if (this.states.get(c.asset.key)?.steps.length || [...c.meshes.values()].some(r => { const g = r.deref()?.geometry; return g && tracker.original(g) !== g; })) this.swapper.waiting.add(c); };
    this.swapper.onShape = list => this.reshape(list);
    this.swapper.saved = key => this.states.get(key)?.steps;
    for (const m of physics) this.colliders.watch(m);
    this.stage.install();
    this.stage.onDraw = scene => this.beforeDraw(scene);
    this.stage.onRedraw = () => this.swapper.wear();
    this.placer.onPut = (object, f) => this.stage.moves(object, f);
    this.stage.onDrawn = () => this.swapper.undress();
    link.onMessage = m => this.message(m);
    link.onLost = why => { this.report("lost line", [why]); this.draw(); };
    this.input = new InputGate(() => this.panel?.root, { toggle: () => this.toggle(), now: () => clock.now(), moved: () => { this.stirred = realNow(); }, handle: (e, onPanel) => this.event(e, onPanel) });
    this.panel = new Panel({
      toggle: () => this.toggle(), submit: text => this.writing ? this.submit(text) : this.answer({ words: text }), answer: choice => this.once(() => this.answer(choice === undefined ? undefined : { choice })), later: () => this.once(() => this.later()), take: note => this.once(() => this.take(note)), scope: all => { this.all = all; this.draw(); },
      slide: (step, param, value, done) => this.setSlider(step, param, value, done),
      undo: () => this.back("undo"), redo: () => this.back("redo"), home: () => this.home(),
    });
    // Changes go in before the frame is drawn, so that this very frame shows them.
    clock.onPausedFrame = () => { this.tick(); this.stage.redraw(); };
    clock.onFrame = () => {
      this.stage.newFrame();
      for (const asset of this.swapper.restless(clock.now())) this.again(asset);
      this.colliders.meet(() => this.swapper.edited());
      this.tick();
    };
    // The tool has left its first message before it started the game.
    link.poll();
    link.send({ t: "ready", at: epoch() });
    clock.drive();
    this.draw();
  }

  // ------------------------------------------------------------------------------------------ every frame

  private readonly soon: (() => void)[] = [];
  /** Calls back at the start of the next frame, paused or not. */
  nextFrame(f: () => void) { this.soon.push(f); }

  /** When the mouse last moved in the running game. */
  private stirred = realNow();

  private tick() {
    this.panel.hide(!this.clock.paused && !this.asking && realNow() - this.stirred > STILL);
    for (const f of this.soon.splice(0)) f();
    // A game that rewrites the page takes the panel along.
    if (!this.panel.root.isConnected) document.body?.appendChild(this.panel.root);
    this.settle();
    if (this.slide) this.applySlide();
    else if (this.clock.paused) for (const asset of [...this.late]) this.again(asset, true);
    this.link.poll();
    this.driver?.frame();
    if (this.clock.paused) { this.look.frame(); this.free(); }
  }

  /** Reports edits once a frame with them is out. This runs at the start of a frame, when the one before is on its way. */
  private settle() {
    if (!this.waiting.length) { if (this.swapper.untidy) this.swapper.tidy(); return; }
    const stats = (this.stage.view?.renderer as { getHybridStats?(): Record<string, unknown> } | undefined)?.getHybridStats?.();
    this.waiting = this.waiting.filter(w => {
      if (this.stage.draws === w.draws) return true;
      if (w.key && this.late.size) return true;
      // New shaders still compile: the edit is only partly on screen. Other reasons for drawing without rays stay.
      if (stats && (stats.rasterReason === "pipeline-compiling" || stats.pendingMeshes || stats.pendingPrograms) && w.tries++ < 600) return true;
      if (w.note === undefined && w.key === "") {
        this.slides.push(epoch() - w.received);
        this.slideStages.push({ wait: w.started! - w.received, build: w.build, show: w.applied - w.started! - w.build, draw: epoch() - w.applied, frames: w.tries + 1 });
        return false;
      }
      this.link.send({ t: "shown", key: w.key, note: w.note, received: w.received, applied: w.applied, frame: epoch(), build: w.build, stats: stats && pickStats(stats) });
      const row = this.rows.find(r => r.id === w.note);
      if (row) { row.busy = false; this.draw(); }
      return false;
    });
    if (!this.waiting.length || this.waiting.length > 30) this.swapper.tidy();
  }

  // ------------------------------------------------------------------------------------------ pause

  toggle() { if (this.clock.paused) void this.resume(); else this.pause(); }

  pause() {
    if (this.clock.paused) return;
    this.clock.pause();
    this.input.pause();
    this.colliders.meet(() => this.swapper.edited());
    this.report("unfit", [...this.swapper.unfit.keys()].filter(a => this.states.get(a.key)?.steps.length).map(a => `The saved edit of ${a.name} does not show: the game has given it another shape.`));
    this.report("lost", this.tracker.missing().map(key => `The saved edit of ${key.replace(/^code:|-\w+$/g, "")} is not in this picture: no object here looks like the one it was made for.`));
    this.draw();
  }

  /** Puts messages about saved edits above the notes, in place of the last ones of their kind. */
  private report(kind: string, lines: string[]) {
    const others = this.rows.filter(r => r.kind !== kind), mine = lines.map(status => ({ id: 0, kind, text: "", status, bad: true }));
    this.rows.splice(0, Infinity, ...mine, ...others);
  }

  async resume() {
    if (!this.clock.paused || this.leaving) return;
    this.tidySlide();
    for (const asset of [...this.late]) this.again(asset);
    this.look.end();
    // What the player still does until the game has its pointer again is not for the free camera.
    this.leaving = true;
    try {
      if (this.stage.free) {
        this.home();
        // The game finds the objects and the pictures as its own camera saw them last.
        await new Promise<void>(done => this.nextFrame(done));
      }
      await this.input.resume();
    } finally { this.leaving = false; }
    for (const o of this.answers.open) o.later = false;
    this.panel.freshInput();
    if (this.up) this.up.typed = false;
    this.selected = undefined; this.mark = undefined; this.spot = undefined; this.flag = undefined; this.error = undefined; this.why = undefined;
    this.clock.resume();
    this.draw();
  }

  private event(e: Event, onPanel: boolean) {
    const key = e as KeyboardEvent;
    // While a note is being written, undo is the text's.
    // Held down, or in the middle of a word that is being composed, it means something else.
    if (e.type === "keydown" && key.code === "Escape" && this.clock.paused && this.asking) { if (!key.repeat && !key.isComposing && !(this.panel.typing && this.writing)) this.answer(); }
    else if (e.type === "keydown" && key.code === "KeyZ" && (key.metaKey || key.ctrlKey) && !(onPanel && this.panel.typing)) { e.preventDefault(); this.back(key.shiftKey ? "redo" : "undo"); }
    // Clicking a button must not end typing in the note, but the panel's own controls need their events.
    else {
      if (onPanel) this.panel.handle(e);
      if (this.clock.paused && !this.leaving) this.look.handle(e, onPanel);
    }
  }

  // ------------------------------------------------------------------------------------------ looking around

  private moved() {
    this.stage.looked();
    this.remark();
    this.draw();
  }

  /** The mark stays on the clicked place when the player looks from elsewhere, and when the object moves. */
  private remark() { this.mark = this.spot && this.project(this.spot.at.clone().applyMatrix4(carrierOf(this.spot.on))); }

  /** Back to where the game's own camera stands. */
  home() {
    if (!this.stage.free) return;
    this.stage.looked();
    this.stage.free = undefined;
    this.moved();
  }

  /** Where the main view shows a place in the world. */
  private project(p: THREE.Vector3): { x: number; y: number } | undefined {
    const { view } = this.stage, box = view?.renderer.domElement.getBoundingClientRect(), at = view && p.clone().applyMatrix4(view.camera.matrixWorldInverse);
    if (!view?.area || !box || at!.z > 0) return;
    const { x, y } = at!.applyMatrix4(view.camera.projectionMatrix), { area } = view, width = box.width || innerWidth, height = box.height || innerHeight;
    if (Math.abs(x) > 1 || Math.abs(y) > 1) return;
    return { x: box.left + (area.x + (x + 1) / 2 * area.z) * width, y: box.top + (area.y + (1 - y) / 2 * area.w) * height };
  }

  // ------------------------------------------------------------------------------------------ picking

  /** A click on the paused game answers the question that is open, or chooses what the next note is about. */
  private click(x: number, y: number, began: number) {
    const { answered, up } = this;
    // The second half of a double click.
    if (answered && began - answered.at < SOONEST && Math.hypot(x - answered.x, y - answered.y) < 8) return;
    // Nobody has read the question yet that comes up under their hand. They meant to select something.
    if (up && ASKS[up.open.ask.for].click && began > up.since + SOONEST) this.point(x, y); else this.pickAt(x, y);
  }

  pickAt(x: number, y: number): Picked | string {
    this.tidySlide();
    const views = this.stage.views();
    return this.choose(views.length ? this.tracker.silently(() => this.picker.pick(views, x, y)) : tooOld() ?? "The game has not drawn anything yet.", x, y);
  }

  /** Makes what was found the thing that notes and sliders are about. */
  choose(found: Picked | string, x: number, y: number): Picked | string {
    this.pickedAt = epoch();
    this.spot = undefined;
    if (typeof found === "string") { this.error = found; this.selected = undefined; this.mark = undefined; this.panel.blurNote(); }
    else {
      const there = this.project(found.point);
      if (there && Math.hypot(there.x - x, there.y - y) < 3) this.spot = { on: found, at: found.point.clone().applyMatrix4(carrierOf(found).invert()) };
      this.error = undefined; this.selected = found; this.mark = { x, y }; this.all = false; found.copy.claimed = true;
      if (found.made) this.link.send({ t: "made", key: found.asset.key, name: found.asset.name, glb: found.made });
      this.link.send({ t: "picked", key: found.asset.key, copy: found.copy.id, clicked: found.clicked, at: this.pickedAt });
      this.sendCopies(found);
    }
    this.draw();
    if (this.selected) { this.look.still(); this.panel.focusNote(); }
    return found;
  }

  private sendCopies({ asset, copy, place, scene }: Picked) {
    this.link.send({ t: "copies", key: asset.key, name: asset.name, copies: asset.copies.filter(c => inScene(c, scene))
      .map(c => ({ id: c.id, up: c === copy ? place.up! : place.ups?.[c.id] ?? place.up! })) });
  }

  // ------------------------------------------------------------------------------------------ notes

  submit(text: string, all = this.all): number | undefined {
    const s = this.selected;
    if (!s) return;
    this.tidySlide();
    const note = ++this.notes, one = !all && s.clicked.copies > 1, { things, told } = this.tracker.silently(() => movable(this.tracker, this.placer, s)), sight = sightOf(this.stage.view!.camera);
    this.rows.push({ id: note, text, status: "Thinking…", busy: true });
    this.about.set(note, { about: s, sight, things });
    if (this.up) this.up.typed = false;
    this.hands();
    this.link.send({ t: "note", note, key: s.asset.key, text, place: { ...s.place, copy: s.copy.id, ...(all ? { all } : {}), sight, things, ...(one ? { on: [s.copy.id], ups: undefined } : {}) }, clicked: { ...s.clicked, ...(told ? { things: told } : {}) }, clickAt: this.pickedAt, at: epoch() });
    this.draw();
    return note;
  }

  back(t: "undo" | "redo") {
    this.tidySlide();
    if (this.selected && this.states.get(this.selected.asset.key)?.[t]) this.link.send({ t, key: this.selected.asset.key, at: epoch() });
  }

  /** The question that the player is to answer now. Others wait for their turn. */
  get asking(): Open | undefined { return this.answers.open.find(o => !o.later); }

  /** Whether what is typed is a note about the selected object, also while a question about another one is open. */
  private get writing(): boolean {
    const { up, selected } = this;
    return !up || !!selected && (up.typed || !same(selected, up.open.about) && this.pickedAt > up.since + startedAt);
  }

  /** The player is about to fly to what they are asked for, and the keys must not go to the text field. */
  private hands() { if (this.asking && ASKS[this.asking.ask.for].click && !this.panel.typing) this.panel.blurNote(); }

  /** An empty text field is the question's, unless the player is just about to write about something else, or writes it anew. */
  private free() {
    const { up, panel, selected } = this;
    if (!up?.typed) return;
    if (panel.typing) { up.begun = true; return; }
    if (selected && !same(selected, up.open.about) && panel.held && (up.begun || realNow() < up.since + MEANT)) return;
    up.typed = false;
    if (!up.begun) this.hands();
    this.draw();
  }

  /** The second half of a double click is not for the next question, whose buttons are in the same place. */
  private once(f: () => void) { if (realNow() >= this.pressed + SOONEST) { this.pressed = realNow(); f(); } }

  /** Sets the question aside, so that clicks select again. It comes back when the game goes on. */
  later() { const { asking } = this; if (asking) asking.later = true; this.why = undefined; this.draw(); }

  /** Takes up a question that was set aside. */
  take(note: number) {
    const { open } = this.answers, at = open.findIndex(o => o.note === note);
    if (at < 0) return;
    const [o] = open.splice(at, 1);
    open.unshift({ ...o, later: false });
    this.hands();
    this.draw();
  }

  /** The player points at something for the question that is open. */
  point(x: number, y: number): Reply | string {
    const open = this.asking!, said = this.tracker.silently(() => this.answers.point(open, this.stage.views(), x, y));
    if (typeof said === "string") { this.why = said; this.draw(); return said; }
    this.flag = { note: open.note, at: said.at };
    if (said.about) this.about.set(open.note, said.about);
    this.answered = { x, y, at: realNow() };
    this.answer(said.reply);
    return said.reply;
  }

  /** The answer to the question that is open, or none: the note is given up. */
  answer(reply?: Reply) {
    const open = this.asking, row = open && this.rows.find(r => r.id === open.note);
    if (!open) return;
    this.answers.open.splice(this.answers.open.indexOf(open), 1);
    this.why = undefined;
    if (row) { row.status = reply ? "Thinking…" : "Giving it up…"; row.busy = true; }
    this.link.send({ t: "answer", note: open.note, reply, at: epoch() });
    this.hands();
    this.draw();
  }

  /** How an object looks that the player has pointed at, edits and paint included. */
  private looks(mesh: THREE.Mesh, plain?: boolean): Partial<NonNullable<Reply["object"]>> {
    const tag = this.tracker.tag(mesh), copy = tag?.copy, own = plainLook(this.swapper.materialOf(mesh) as unknown as THREE.MeshStandardMaterial, plain);
    try {
      const { model } = evaluate(this.swapper.original(copy!), this.states.get(copy!.asset.key)?.steps ?? [], copy!.id), name = model.parts.find(p => p.id === partId(tag!))!.name;
      return { ...own, color: partFacts(model, undefined, plain).parts.find(p => p.name === name)!.color };
    } catch { return own; }
  }

  // ------------------------------------------------------------------------------------------ messages

  private message(m: ToGame) {
    if (m.t === "hello") {
      for (const a of m.assets) {
        this.states.set(a.key, a);
        this.files(a);
      }
      this.report("unreadable", m.problems ?? []);
      if (m.test) {
        if (m.test.step) this.clock.step = m.test.step;
        if (m.test.seed !== undefined) this.clock.random = seeded(m.test.seed);
      }
      this.driver = new Driver(this, m.test);
    } else if (m.t === "state") this.receive(m);
    else if (m.t === "ask") {
      const about = this.about.get(m.note), row = this.rows.find(r => r.id === m.note);
      if (!about) { this.link.send({ t: "answer", note: m.note, at: epoch() }); return; }
      const open: Open = { note: m.note, ask: m.ask, ...about }, { selected, panel } = this;
      this.answers.open.push(open);
      if (row) row.status = "Waiting for you";
      this.flag = undefined;
      if (this.asking === open) {
        this.up = { open, since: realNow(), begun: panel.typing, typed: !!selected && (panel.typing || panel.held && !same(selected, open.about)) };
        if (!this.up.typed) this.hands();
      }
      this.draw();
    } else if (m.t === "failed" || m.t === "status") {
      if (m.t === "failed" && m.note !== undefined) this.over(m.note);
      const row = this.rows.find(r => r.id === m.note);
      if (row) { row.status = m.t === "failed" ? m.message : m.text; row.bad = m.t === "failed"; row.busy = m.t === "status"; }
      else if (m.t === "failed") this.error = m.message;
      this.draw();
    } else if (m.t === "do") this.driver?.do(m);
  }

  /** A note is done, one way or another. */
  private over(note: number) {
    if (this.flag?.note === note) this.flag = undefined;
    const at = this.answers.open.findIndex(o => o.note === note), known = this.about.get(note);
    if (at >= 0) this.answers.open.splice(at, 1);
    // Operations can come before a question about the same note.
    for (const old of this.about.keys()) if (old <= note - 20 && !this.answers.open.some(o => o.note === old) && !this.rows.find(r => r.id === old)?.busy) this.about.delete(old);
    // The player has played on in the middle of it. What the note was about is what they look at now.
    if (known && !this.selected && this.clock.paused && !this.asking && inScene(known.about.copy, known.about.scene)) { this.selected = known.about; this.all = false; }
  }

  /** Takes in the files that come along with a list. Returns whether there were any with parts. */
  private files({ key, made, parts = {} }: AssetState): boolean {
    if (made) this.tracker.wanted.set(key, fromBase64(made));
    const news = Object.entries(parts);
    for (const [name, data] of news) addParts(name, fromBase64(data));
    return !!news.length;
  }

  private receive(m: ToGame & { t: "state" }) {
    // The tool sends a file once only, also with an answer that a later one overtakes.
    const received = epoch(), { state, note } = m, before = this.states.get(state.key), came = this.files(state);
    if (m.from === "set") {
      const left = (this.unconfirmed.get(state.key) ?? 1) - 1;
      this.unconfirmed.set(state.key, left);
      if (left > 0) return;
    }
    const row = this.rows.find(r => r.id === note);
    if (note !== undefined) this.over(note);
    this.followed = 0;
    const asset = this.tracker.assets.get(state.key), changed = came || JSON.stringify(before?.steps ?? []) !== JSON.stringify(state.steps);
    let build = 0, notes: string[] = [];
    if (asset && changed) {
      try { ({ build, notes } = this.show(asset, state.steps, { quick: this.clock.paused })); } catch (e) {
        const message = (e as Error).message;
        this.link.send({ t: "refused", key: state.key, version: state.version, note, message });
        if (row) { row.status = message; row.bad = true; row.busy = false; } else this.error = message;
        this.draw();
        return;
      }
      this.waiting.push({ key: state.key, note, received, applied: epoch(), build, draws: this.stage.draws, tries: 0 });
    }
    this.states.set(state.key, state);
    // An answer to `set` also follows one that has failed.
    if (changed && m.from !== "set") this.error = undefined;
    if (row) {
      const lines = [m.said, m.cannot && `Not done: ${m.cannot}`, ...m.warnings ?? [], ...notes];
      row.status = lines.filter(Boolean).join(" ") || "Done";
      row.bad = !changed && !!m.cannot;
      row.busy = false;
    }
    this.draw();
  }

  /** Assets with copies that still wait for their version of the last edit. */
  private readonly late = new Set<Asset>();

  /** Shows a list on every copy, or throws and leaves the game as it was. `quick`: the clicked copy now, and others when
   *  there is time. `drawing`: in the middle of a picture. `build`: the milliseconds it took to work out. */
  private show(asset: Asset, steps: Step[], how: { quick?: boolean; drawing?: boolean } = {}): { build: number; notes: string[] } {
    const from = realNow();
    return this.tracker.silently(() => {
      const change = this.swapper.prepareChange(asset, steps, this.selected?.copy, () => !!how.quick && realNow() - from > SOON), build = realNow() - from;
      change.show(how.drawing);
      const places = this.placer.show(asset, steps, this.swapper.waiting);
      if (this.spot) this.remark();
      if (this.clock.paused) for (const c of change.models.keys()) { let o: THREE.Object3D | null | undefined = c.meshes.values().next().value?.deref(); while (o?.parent) o = o.parent; if ((o as THREE.Scene)?.isScene) this.stage.touch(o!); }
      if (change.late) this.late.add(asset); else this.late.delete(asset);
      return { build, notes: [...change.notes, ...places, ...this.troubles.splice(0)] };
    });
  }

  /** Shows what an asset has once more. Nothing is lost when that fails: the edit stays in the project. */
  private again(asset: Asset, quick = false, drawing = false): string | undefined {
    const state = this.states.get(asset.key);
    this.late.delete(asset);
    if (state) try { this.show(asset, state.steps, { quick, drawing }); } catch (e) { return (e as Error).message; }
  }

  /** The game is about to draw a scene, so whatever it has just put there is as it wants it. That is when saved edits go
   *  on: earlier, the game's own set-up code would work on an edited object. */
  private beforeDraw(scene: THREE.Scene) {
    const { tracker, swapper } = this;
    swapper.undress();
    tracker.settle(scene);
    const assets = swapper.disturbed(), saved = new Set<Asset>();
    for (const c of swapper.waiting) if (inScene(c, scene)) { swapper.waiting.delete(c); assets.add(c.asset); saved.add(c.asset); }
    for (const asset of assets) {
      const message = this.again(asset, false, true);
      // The panel says what is wrong with a saved edit. A shape that the game puts there for a while is no fault.
      if (message && saved.has(asset)) this.link.send({ t: "refused", key: asset.key, version: this.states.get(asset.key)!.version, message });
    }
    this.placer.keep();
    swapper.wear();
  }

  /** What went wrong beside the edit itself. */
  private readonly troubles: string[] = [];

  /** Meshes with a new shape that the physics library has not heard of, with the shape it knows. */
  private readonly reshaped = new Map<THREE.Mesh, THREE.BufferGeometry>();

  private reshape(list: { mesh: THREE.Mesh; before: THREE.BufferGeometry }[]) {
    for (const { mesh, before } of list) if (!this.reshaped.has(mesh)) this.reshaped.set(mesh, before);
    // Nothing falls or collides while a slider is dragged.
    if (!this.unsent) this.follow();
  }

  private follow() {
    const byAsset = new Map<Asset, Set<Copy>>(), before = new Map(this.reshaped);
    this.reshaped.clear();
    for (const mesh of before.keys()) { const c = this.tracker.tag(mesh)?.copy; if (c) byAsset.set(c.asset, (byAsset.get(c.asset) ?? new Set()).add(c)); }
    // The edit is on screen by now, and stays there whatever the physics library says.
    for (const [asset, copies] of byAsset) try { this.followed += this.colliders.follow([...copies], before, asset.copies); } catch (e) { this.troubles.push(`Its collision shape stays as it was: ${(e as Error).message ?? e}`); }
  }

  // ------------------------------------------------------------------------------------------ sliders

  private applySlide() {
    const s = this.slide!, state = this.states.get(s.key), asset = this.tracker.assets.get(s.key);
    this.slide = undefined;
    if (!state || !asset) return;
    // Keep the knob's step id until the drag ends. The tool assigns the lasting one on save.
    const steps = state.steps.flatMap(step => {
      if (step.id !== s.step) return [step];
      const tuned = { ...step, values: { ...step.values, [s.param]: s.value } };
      if (!s.copy || step.on?.length === 1) return [tuned];
      return [{ ...step, id: "~" + step.id, except: [...step.except ?? [], s.copy] }, { ...tuned, on: [s.copy] }];
    });
    const { unsent } = this;
    if (!s.done) this.unsent = { ...s, done: true };
    try {
      if (steps.find(x => x.id === s.step)?.values[s.param] !== state.steps.find(x => x.id === s.step)?.values[s.param]) {
        const started = epoch(), { build } = this.show(asset, steps, { quick: this.clock.paused });
        this.waiting.push({ key: "", received: s.at, started, applied: epoch(), build, draws: this.stage.draws, tries: 0 });
        this.states.set(s.key, { ...state, steps });
        this.error = undefined;
      }
      if (s.done) { this.unconfirmed.set(s.key, (this.unconfirmed.get(s.key) ?? 0) + 1); this.link.send({ t: "set", key: s.key, copy: s.copy, step: s.step, param: s.param, value: s.value, at: s.at }); this.unsent = undefined; }
    } catch (e) { this.error = (e as Error).message; this.unsent = unsent; }
    if (!this.unsent) this.follow();
    this.draw();
  }
  private unsent?: NonNullable<LiveEdit["slide"]>;
  /** A drag that ended without the browser saying so still has to be saved. */
  private tidySlide() {
    if (this.slide) this.applySlide();
    if (this.unsent) { this.slide = this.unsent; this.applySlide(); }
  }
  setSlider(step: string, param: string, value: number, done: boolean) {
    const s = this.selected;
    if (s) this.slide = { key: s.asset.key, copy: !this.all && s.clicked.copies > 1 ? s.copy.id : undefined, step, param, value, done, at: epoch() };
  }

  // ------------------------------------------------------------------------------------------ the panel

  draw() {
    const { asking } = this;
    if (asking !== this.up?.open) this.up = asking && { open: asking, since: realNow(), begun: this.panel.typing, typed: this.panel.typing && !!this.selected };
    const s = this.selected, state = s && this.states.get(s.asset.key);
    const sliders: ShownSlider[] = [];
    for (const r of state?.sliders ?? []) {
      const step = state!.steps.find(x => x.id === r.step), p = step && OPERATIONS[step.op].params[r.param] as NumberParam | undefined;
      if (!step || p?.kind !== "number" || !applies(step, s!.copy.id) || step.thing?.nth !== undefined && step.thing.nth !== s!.nth) continue;
      const mid = r.mid ?? step.values[r.param] as number;
      sliders.push({ ...r, min: p.near ? Math.max(p.min, mid - p.near) : p.min, max: p.near ? Math.min(p.max, mid + p.near) : p.max, by: p.step, value: step.values[r.param] as number, unit: p.unit });
    }
    const c = s?.clicked, open = asking, noted = (o: Open) => this.rows.find(r => r.id === o.note)?.text ?? "";
    this.panel.draw({
      paused: this.clock.paused, title: s && (c!.part && c!.part.toLowerCase() !== s.asset.name.toLowerCase() ? `${s.asset.name}, ${c!.part}` : s.asset.name),
      detail: s && `${c!.size.join(" × ")} m${c!.copies > 1 ? `, copy ${s.copy.id.split("#")[1]}` : ""}`,
      error: this.error, copies: c?.copies ?? 0, together: c?.together, all: this.all, editable: !!s, rows: this.rows, sliders, undo: !!state?.undo, redo: !!state?.redo, mark: this.mark, away: !!this.stage.free,
      flag: this.flag && this.project(this.flag.at), ask: open && { text: noted(open), about: open.about.asset.name, say: open.ask.say, options: open.ask.options ?? [], why: this.why }, writing: this.writing,
      later: this.answers.open.filter(o => o.later).map(o => ({ note: o.note, text: noted(o), about: o.about.asset.name })),
    });
  }

  get collidersFollowed() { return this.followed; }
}

const pickStats = (s: Record<string, unknown>) => Object.fromEntries(["active", "rasterReason", "pendingMeshes", "pendingPrograms", "instances", "triangles", "skippedMeshes"].map(k => [k, s[k]]));

/** Called by the generated entry. The game's source has been rewritten to read its clock from `__live`. */
export const live = new LiveEdit();
(globalThis as unknown as { __live: unknown }).__live = live.clock.game;
reachWorkers();
