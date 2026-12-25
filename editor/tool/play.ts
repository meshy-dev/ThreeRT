// Runs a game with the live editor and answers it: notes go to the LLM, edits go to the project's edits folder, and
// changes made there by anyone else go to the game.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { EventEmitter } from "node:events";
import { messageFile, type AssetState, type Clicked, type TestRun, type ToGame, type ToTool } from "../game/messages.ts";
import type { Reply } from "./claude.ts";
import type { LiveBuild, LivePage } from "./build.ts";
import { PageLine } from "./page.ts";
import { newClick, placeAfter, type Ask, type Reply as Said, type Round } from "../asset/asks.ts";
import { loadModel } from "../asset/model.ts";
import type { Place, Plan, Step } from "../asset/plan.ts";
import { stamp, Store, writeWhole } from "../asset/store.ts";

/** Turns a note into a plan. `repair` gets the refusal of its last plan and may try once more. */
export interface NoteWriter {
  /** An object was clicked: whatever can be prepared for its first note can start now. */
  prepare?(): void;
  plan(ask: { store: Store; key: string; note: string; place: Place; clicked?: Clicked; /** A JPEG of the object. */ picture?: Uint8Array;
    /** What the model has asked the player about this note, and their answers. Absent: nobody is there who could answer. */ rounds?: Round[] }, on?: (stage: string) => void,
    /** Gets a plan that has passed the check, before its sliders are known. The full answer follows. */
    early?: (plan: Plan, said: string) => void): Promise<Answer>;
  close(): void;
}
/** `ask`: the model needs this from the player first. The plan is empty then. */
export interface Answer { plan: Plan; ask?: Ask; said?: string; check(plan: Plan): void; repaired: boolean; /** Why the first plan was refused. */ refused?: string; reply?: Reply; ms: Record<string, number> }

/** One note's way, all on the same clock: milliseconds after the note was sent (the click comes before). */
export interface Timing { note: string; key: string; ok: boolean; click: number; described: number; /** The operations are known. */ reply: number; /** The whole answer is there. */ answered: number; applied: number; frame: number; saved: number; build: number; repaired: boolean; /** How many questions the player has answered first. The clock then starts at the last answer. */ rounds: number }
/** The page that a note came from is gone. */
class Gone extends Error {}
/** A note in the line for its asset. `on`: the copies it is about, if not all. `go`: what it does when its turn comes. */
interface Turn { readonly on?: string[]; works: boolean; go?: () => void }

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const epoch = () => performance.timeOrigin + performance.now();

/** The edits while a game is open. A mesh that the game builds in code gets its file with the first edit that stays: a
 *  click alone changes nothing in the project. */
class OpenStore extends Store {
  /** The clicked ones that had neither a list nor a file. */
  private readonly built = new Map<string, ReturnType<Store["source"]>>();
  override saveMade(key: string, glb: Uint8Array) {
    if (existsSync(this.file(key)) || super.hasSource(key)) super.saveMade(key, glb);
    else this.built.set(key, { hash: createHash("sha256").update(glb).digest("hex"), bytes: glb, model: loadModel(glb) });
  }
  override hasSource(key: string) { return this.built.has(key) || super.hasSource(key); }
  override source(key: string) { return this.built.get(key) ?? super.source(key); }
  override apply(...how: Parameters<Store["apply"]>) {
    const done = super.apply(...how), mine = this.built.get(how[0]);
    if (mine && done.changed) super.saveMade(how[0], mine.bytes);
    return done;
  }
  override drop(key: string, id: number) {
    super.drop(key, id);
    if (this.built.has(key) && !existsSync(this.file(key))) rmSync(join(this.folder, "made", basename(this.file(key), ".json") + ".glb"), { force: true });
  }
}

export class Session extends EventEmitter {
  readonly store: Store;
  readonly build: LiveBuild | LivePage;
  private readonly writer?: NoteWriter;
  private child?: ChildProcess;
  /** For a game in a browser's page: the line to it, and its address. */
  private page?: PageLine;
  private server?: { url: string; close(): Promise<void> };
  /** The page of a desktop game that reads the messages, how many it has been sent, and how many of them are deleted. */
  private reader = 0;
  private sent = 0;
  private gone = 0;
  /** The files with parts, by name, and the sources of meshes built in code, by key, that the page has. */
  private readonly given = new Set<string>();
  /** What the game has been told about the files with parts that an asset's list names and that are not there. */
  private readonly lost = new Map<string, string>();
  /** The same for the message that goes out next. The game shows what came last. */
  private readonly untold: string[] = [];
  private test?: TestRun;
  private asks = 0;
  private readonly answers = new Map<number, { done(v: unknown): void; fail(e: Error): void }>();
  /** The questions that wait for the player, by their notes. */
  private readonly asked = new Map<number, { done(v: Said | undefined): void; fail(e: Error): void }>();
  /** The notes on each asset, in the order they were written. */
  private readonly queues = new Map<string, Turn[]>();
  private readonly times = new Map<number, Partial<Timing> & { at: number }>();
  private readonly timings: Timing[] = [];
  /** The version each note has just made, until the game shows or refuses it. */
  private readonly fresh = new Map<number, { key: string; version: number }>();
  /** Why the game could not show what a note made. */
  private readonly refusals = new Map<number, string>();
  private stamps = new Map<string, string>();
  private readonly listed = new Map<string, string>();
  private watching?: ReturnType<typeof setInterval>;
  readonly log: string[] = [];
  readonly trace: unknown[] = [];
  exit?: Promise<number | null>;

  constructor(build: LiveBuild | LivePage, writer?: NoteWriter) {
    super();
    this.build = build; this.writer = writer;
    this.store = new OpenStore(build.project);
  }

  /** Serves a game that runs in a page. Resolves with its address. "ready" tells of every page that has opened it. */
  async serve(opts: { test?: TestRun; port?: number } = {}): Promise<string> {
    const { site, page: name } = this.build as LivePage, { serveFolder } = await import("../../cli/src/web.ts");
    this.test = opts.test;
    const page = this.page = new PageLine({
      hello: () => [JSON.stringify(this.hello())],
      receive: line => void this.hear(line),
    });
    this.server = await serveFolder(site, { port: opts.port, on: page.on });
    this.stamps = this.files();
    this.watching = setInterval(() => this.watch(), 100);
    return this.server.url + (name === "index.html" ? "" : name.split("/").map(encodeURIComponent).join("/"));
  }

  /** Starts the game. Resolves when the tool inside it runs. */
  start(flags: string[], opts: { test?: TestRun; echo?: boolean } = {}): Promise<void> {
    const { out, binary, runtime, script } = this.build as LiveBuild, owner = join(out, "live", "session");
    // Two games would read each other's messages.
    const other = existsSync(owner) ? Number(readFileSync(owner, "utf8")) : 0;
    if (other && alive(other)) return Promise.reject(new Error(`This game is already open for editing (process ${other}). Close it first, or use another --out.`));
    this.clear();
    this.stamps = this.files();
    this.test = opts.test;
    const child = this.child = spawn(binary, ["--runtime", runtime, "--script", script, ...flags], { cwd: out, stdio: ["ignore", "ignore", "pipe"] });
    writeWhole(owner, String(child.pid));
    let rest = "";
    const ready = new Promise<void>((done, fail) => {
      this.once("ready", done);
      this.exit = new Promise(over => child.on("exit", code => {
        over(code);
        clearInterval(this.watching);
        this.clear();
        rmSync(owner, { force: true });
        for (const a of this.answers.values()) a.fail(new Error("The game has ended"));
        this.answers.clear();
        this.drop("The game has ended");
        fail(new Error(`The game ended with code ${code} before it was ready.\n${this.log.slice(-12).join("\n")}`));
        this.emit("exit", code);
      }));
      child.on("error", fail);
    });
    ready.catch(() => {});
    child.stderr!.setEncoding("utf8").on("data", (text: string) => {
      const lines = (rest + text).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const at = line.indexOf("@live ");
        if (at >= 0 && at < 12 && this.hear(line.slice(at + 6))) continue;
        this.log.push(line);
        if (this.log.length > 2000) this.log.splice(0, 1000);
        if (opts.echo && !/"rasterReason"/.test(line)) console.error(line);
      }
    });
    this.watching = setInterval(() => this.watch(), 100);
    return ready;
  }

  /** A page of the game starts, the first one or one that was loaded again. Its first message has every list that can be
   *  read, and what is wrong with the others. */
  private hello(): ToGame {
    // Whatever the page before it still waited for is gone. The next one counts its notes from 1 again.
    this.pages++;
    for (const a of this.answers.values()) a.fail(new Error("The game has been opened again"));
    this.drop("the game has been opened again");
    for (const known of [this.answers, this.fresh, this.refusals, this.times, this.given, this.lost, this.listed]) known.clear();
    const { keys, problems } = this.store.edited(), lines = problems.map(p => p.message);
    const assets = keys.flatMap(k => { try { return [this.state(k, m => lines.push(m))]; } catch (e) { lines.push((e as Error).message); return []; } });
    return { t: "hello", assets, test: this.test, ...(lines.length ? { problems: lines } : {}) };
  }

  /** How often the game has been opened. */
  private pages = 0;

  /** Nobody will answer these any more. */
  private drop(why: string) { for (const a of this.asked.values()) a.fail(new Gone(why)); this.asked.clear(); }

  get pid() { return this.child?.pid; }

  stop() { clearInterval(this.watching); this.child?.kill(); this.page?.close(); void this.server?.close(); }

  private clear() {
    const dir = join(this.build.out, "_assets");
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.startsWith("11fe".repeat(12))) rmSync(join(dir, f), { force: true });
    this.sent = this.gone = 0;
  }

  send(m: ToGame) {
    if (this.page) this.page.send(JSON.stringify(m));
    else writeWhole(join(this.build.out, "_assets", messageFile(this.sent++, this.reader)), JSON.stringify(m));
    for (const message of this.untold.splice(0)) this.send({ t: "failed", message });
  }

  /** Has the driver inside the game do something and waits for its answer. */
  do<T = any>(act: string, more: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.asks;
    return new Promise<T>((done, fail) => {
      this.answers.set(id, { done: v => done(v as T), fail });
      this.send({ t: "do", id, act, ...more });
    });
  }

  /** The next message of a kind. */
  next<T extends ToTool["t"]>(t: T, fits: (m: ToTool & { t: T }) => boolean = () => true, ms = 30000): Promise<ToTool & { t: T }> {
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { this.off(t, see); fail(new Error(`No "${t}" from the game in ${ms} ms.\n${this.log.filter(l => !/rasterReason/.test(l)).slice(-8).join("\n")}`)); }, ms);
      timer.unref();
      const see = (m: ToTool & { t: T }) => { if (fits(m)) { clearTimeout(timer); this.off(t, see); done(m); } };
      this.on(t, see);
    });
  }

  /** The files with parts that these steps need and the game has not had yet. `lost` gets a line for each that is not there. */
  private unsent(steps: Step[], lost: string[]) { return this.store.parts(steps.filter(s => s.file && !this.given.has(s.file)), lost); }

  /** The list in force, with the files that the game has not had yet. The rest of a list works without its files, so
   *  `tell` hears once what is not there, and watch() looks out for it. */
  state(key: string, tell = (message: string) => { this.untold.push(message); }): AssetState {
    const { version, steps, sliders, undo, redo } = this.store.get(key);
    const file = basename(this.store.file(key));
    if (undo || redo) this.listed.set(file, key); else this.listed.delete(file);
    const made = (undo || redo) && key.startsWith("code:") && !this.given.has(key) ? Buffer.from(this.store.source(key).bytes).toString("base64") : undefined;
    const missing: string[] = [], parts = [...this.unsent(steps, missing)].map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]);
    for (const [name] of parts) this.given.add(name);
    if (made) this.given.add(key);
    const message = missing.join("\n"), told = this.lost.get(key);
    if (message) this.lost.set(key, message); else this.lost.delete(key);
    if (message && message !== told) tell(message);
    return { key, version, steps, sliders, undo, redo, made, ...(parts.length ? { parts: Object.fromEntries(parts) } : {}) };
  }

  /** Takes a line from the game if it is a message. The game's own log can have one that only begins like one. */
  private hear(line: string): boolean {
    let m: ToTool | undefined;
    try { m = JSON.parse(line) as ToTool; } catch { /* no message */ }
    if (typeof m?.t !== "string") return false;
    this.receive(m);
    return true;
  }

  private receive(m: ToTool) {
    try { this.handle(m); } catch (e) {
      this.send({ t: "failed", note: "note" in m ? m.note : undefined, message: (e as Error).message });
      // The game shows a slider's value before it is saved. It has to show what is saved.
      if (m.t === "set") try { this.answer(m.key, { from: "set" }); } catch { /* It has just been told that this file can't be read. */ }
    }
    this.emit(m.t, m);
  }

  private handle(m: ToTool) {
    const { store } = this;
    switch (m.t) {
      case "hello": this.clear(); this.reader = m.page; this.send(this.hello()); return;
      // A window that is covered draws nothing and reads nothing, so the tool can't guess how far the game is.
      case "read": for (; this.gone < m.count; this.gone++) rmSync(join(this.build.out, "_assets", messageFile(this.gone, this.reader)), { force: true }); return;
      case "did": {
        const a = this.answers.get(m.id);
        this.answers.delete(m.id);
        if (m.error !== undefined) a?.fail(new Error(m.error)); else a?.done(m.result);
        return;
      }
      case "trace": this.trace.push(...m.frames); return;
      case "picked": this.writer?.prepare?.(); return;
      case "copies": store.noteCopies(m.key, m.name, m.copies); return;
      case "made": store.saveMade(m.key, new Uint8Array(Buffer.from(m.glb, "base64"))); this.given.add(m.key); return;
      case "set": store.set(m.key, m.step, m.param, m.value, "slider", undefined, m.copy); this.answer(m.key, { from: "set" }); this.export(m.key); return;
      case "undo": case "redo": store.move(m.key, m.t === "undo" ? -1 : 1); this.answer(m.key, { from: m.t }); this.export(m.key); return;
      case "note": this.enqueue(m); return;
      case "answer": { const a = this.asked.get(m.note); this.asked.delete(m.note); a?.done(m.reply); return; }
      case "refused": {
        const made = m.note === undefined ? undefined : this.fresh.get(m.note);
        // Only what a note has just made is taken back. Saved edits stay, whatever the game says about them.
        if (made?.key !== m.key || made.version !== m.version) { this.send({ t: "failed", note: m.note, message: m.message }); return; }
        this.fresh.delete(m.note!);
        this.refusals.set(m.note!, m.message);
        this.times.delete(m.note!);
        store.drop(m.key, m.version);
        this.answer(m.key, {});
        return;
      }
      case "shown": {
        if (m.note !== undefined) this.fresh.delete(m.note);
        const t = m.note === undefined ? undefined : this.times.get(m.note);
        if (!t) return;
        Object.assign(t, { applied: m.applied - t.at, frame: m.frame - t.at, build: m.build, ok: true });
        this.finish(m.note!);
        return;
      }
    }
  }

  /** Sends the list in force, after this session has changed it or has looked again. */
  private answer(key: string, more: Partial<ToGame & { t: "state" }>) {
    const file = basename(this.store.file(key)), { wrote } = this.store, mine = wrote.get(file);
    // Only this one writing is no news: another asset's file, or this one written again since, still is.
    if (mine) { this.stamps.set(file, mine); wrote.delete(file); }
    this.send({ t: "state", state: this.state(key), ...more });
  }

  // ------------------------------------------------------------------------------------------ notes

  /** Notes on one asset run one at a time, in the order they were written. Notes on different assets don't wait for each
   *  other, and one on other copies goes on while the player is asked about this one. */
  private enqueue(m: ToTool & { t: "note" }) {
    const line = this.queues.get(m.key) ?? [], turn: Turn = { on: m.place.on, works: false }, page = this.pages;
    this.queues.set(m.key, line);
    line.push(turn);
    const mine = this.turn(m.key, turn);
    if (turn.go) this.send({ t: "status", note: m.note, text: "Waiting for the note before it…" });
    void mine.then(() => this.note(m, page, turn)).catch(e => { this.send(e instanceof Gone || page !== this.pages ? { t: "failed", message: `“${m.text}” was given up: ${(e as Error).message}.` } : { t: "failed", note: m.note, message: (e as Error).message }); this.emit("noted", { note: m.note, error: (e as Error).message }); })
      .then(() => { line.splice(line.indexOf(turn), 1); if (line.length) this.advance(m.key); else this.queues.delete(m.key); });
  }

  /** Resolves when it is this note's turn to work on the asset. */
  private turn(key: string, turn: Turn): Promise<void> { return new Promise(go => { turn.go = go; this.advance(key); }); }

  private advance(key: string) {
    const line = this.queues.get(key)!, beside = (a: Turn, b: Turn) => !!a.on && !!b.on && !a.on.some(c => b.on!.includes(c));
    if (line.some(t => t.works)) return;
    const turn = line.find((t, i) => t.go && line.slice(0, i).every(o => beside(o, t)));
    if (!turn) return;
    const go = turn.go!;
    turn.works = true; turn.go = undefined;
    go();
  }

  /** Hands the game back to the player with a question. Undefined: they have given the note up. */
  private ask(note: number, ask: Ask, page: number): Promise<Said | undefined> {
    if (page !== this.pages) throw new Gone("the game has been opened again");
    return new Promise((done, fail) => { this.asked.set(note, { done, fail }); this.send({ t: "ask", note, ask }); });
  }

  /** One note, however often the model and the player take turns: nothing changes before the model has all it needs, and
   *  then it is one version, which one undo takes back. */
  private async note(m: ToTool & { t: "note" }, page: number, turn: Turn) {
    if (!this.writer) throw new Error("No LLM is connected, so notes can't be read. Sliders, undo and the command line still work.");
    if (page !== this.pages) throw new Gone("the game has been opened again");
    // A page that is opened in the meantime has notes of its own with these numbers.
    const mine = () => page === this.pages ? m.note : undefined, tell = (text: string) => { if (mine() !== undefined) this.send({ t: "status", note: m.note, text }); };
    const t: Partial<Timing> & { at: number } = { at: m.at, note: m.text, key: m.key, click: m.clickAt - m.at };
    this.times.set(m.note, t);
    tell("Thinking…");
    const rounds: Round[] = [];
    let { place, clicked } = m;
    const show = (plan: Plan, said?: string) => {
      const done = this.store.apply(m.key, plan, place, "note", m.text);
      if (done.changed && mine() !== undefined) this.fresh.set(m.note, { key: m.key, version: done.version });
      this.answer(m.key, { note: mine(), said, cannot: plan.cannot, warnings: done.warnings.map(w => w.message) });
      if (done.changed) { this.export(m.key); t.saved = epoch() - t.at; }
      return done;
    };
    let first: { plan: Plan; done: ReturnType<typeof show> } | undefined, answer: Answer;
    for (;;) {
      try {
        answer = await this.writer.plan({ store: this.store, key: m.key, note: m.text, place, clicked, rounds }, stage => {
          if (stage === "described") t.described = epoch() - t.at;
          if (stage === "lost") tell("No answer yet. Asking once more…");
        }, (plan, said) => {
          t.reply = epoch() - t.at;
          // What goes wrong here goes wrong again with the whole answer, and is reported then.
          try { first = { plan, done: show({ ...plan, sliders: [] }, said) }; } catch { /* see above */ }
        });
      } catch (e) {
        // The edit is on screen. That its sliders never came is no reason to take it back.
        if (!first?.done.changed) throw e;
        answer = { plan: first.plan, check() {}, repaired: false, ms: {} };
      }
      if (!answer.ask) break;
      // The question came after some operations. They come again with the rest.
      if (first?.done.changed) { this.store.drop(m.key, first.done.version); this.answer(m.key, {}); }
      first = undefined;
      const said = this.ask(m.note, answer.ask, page);
      turn.works = false;
      this.advance(m.key);
      const reply = await said;
      if (!reply) {
        this.times.delete(m.note);
        this.answer(m.key, { note: m.note, said: "Given up. Nothing was changed." });
        this.emit("noted", { note: m.note, answer, rounds, given: true });
        return;
      }
      rounds.push({ ask: answer.ask, reply, steps: this.store.get(m.key).steps });
      const bit = newClick(rounds);
      place = placeAfter(m.place, rounds);
      if (bit) clicked = { ...m.clicked, part: bit.name, facing: bit.side, height: bit.height, things: bit.told ?? m.clicked.things };
      t.at = epoch();
      const on = this.turn(m.key, turn);
      if (turn.go) tell("Waiting for the other note…");
      await on;
      tell("Thinking…");
    }
    t.rounds = rounds.length;
    t.answered = epoch() - t.at;
    t.reply ??= t.answered;
    t.repaired = answer.repaired;
    // The operations are in the list already. If they were undone or built on since, that stands.
    const early = first?.done.changed ? first.done : undefined, refused = this.refusals.get(m.note);
    this.refusals.delete(m.note);
    if (early && refused !== undefined) throw new Error(refused);
    const { sliders, ...rest } = answer.plan, same = JSON.stringify(rest) === JSON.stringify(first?.plan);
    let done: ReturnType<typeof show>;
    if (early && (same || this.store.get(m.key).version !== early.version)) {
      done = { ...early, sliders: this.store.setSliders(m.key, early.version, { ...rest, sliders }) };
      this.answer(m.key, same ? {} : { note: mine(), said: answer.said, cannot: answer.plan.cannot, warnings: early.warnings.map(w => w.message) });
    } else {
      if (early) { this.store.drop(m.key, early.version); t.frame = undefined; }
      done = show(answer.plan, answer.said);
    }
    if (mine() !== undefined) if (done.changed) this.finish(m.note); else this.times.delete(m.note);
    this.emit("noted", { note: m.note, answer, done, rounds });
  }

  private finish(note: number) {
    const t = this.times.get(note);
    if (!t || t.saved === undefined || t.answered === undefined || t.frame === undefined) return;
    this.times.delete(note);
    const { at, ...timing } = t;
    void at;
    this.timings.push(timing as Timing);
    this.emit("timing", timing);
  }

  /** Writes the edited files for other programs. An edit stands even when that fails. */
  private export(key: string) {
    try { if (this.store.get(key).version && this.store.hasSource(key) && !this.lost.has(key)) this.store.export(key); } catch (e) { this.send({ t: "failed", message: (e as Error).message }); }
  }

  // ------------------------------------------------------------------------------------------ other people's edits

  private files() {
    const out = new Map<string, string>();
    if (existsSync(this.store.folder)) for (const f of readdirSync(this.store.folder)) {
      if (f.endsWith(".json") && f !== "map.json") try { out.set(f, stamp(join(this.store.folder, f))); } catch { /* just replaced */ }
    }
    return out;
  }

  /** Tells the game about the files that somebody else has written. */
  private watch() {
    const now = this.files(), changed = [...now].filter(([f, t]) => this.stamps.get(f) !== t);
    this.stamps = now;
    const tell = (key: () => string) => { try { this.send({ t: "state", state: this.state(key()), from: "cli" }); } catch (e) { this.send({ t: "failed", message: (e as Error).message }); } };
    for (const [f] of changed) tell(() => this.store.keyOf(f));
    // After a deletion it is too late to read the asset's name from its list.
    for (const [f, key] of this.listed) if (!now.has(f)) tell(() => key);
    // A file with parts can come after the list that names it, or be brought back.
    for (const [key, told] of this.lost) {
      const still: string[] = [];
      try { this.unsent(this.store.get(key).steps, still); } catch { continue; }
      if (still.join("\n") !== told) tell(() => key);
    }
  }
}
