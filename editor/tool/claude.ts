// Asks a model through the `claude` command that is signed in on this machine. For development only: a released tool
// needs its users' own API keys, behind the same Model interface.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Setup { model: string; effort: string; system: string; schema: object }
export interface Reply { value: unknown; ms: number; inputTokens?: number; outputTokens?: number; thinkingTokens?: number; /** Share of the account's window that is used up. */ window?: number }
/** One note and its repair. `draft` gets the answer without its sliders as soon as that much of it has arrived. */
export interface Talk { ask(content: string | object[], draft?: (value: unknown) => void): Promise<Reply>; close(): void }
/** `fresh`: not with a process that has been waiting, as whatever went wrong with the last one may have happened to it too. */
export interface Model { open(fresh?: boolean): Talk; warm?(): void; close(): void }

export class LimitError extends Error {
  readonly resetsAt?: number;
  constructor(message: string, resetsAt?: number) { super(message); this.resetsAt = resetsAt; }
}
/** No answer has come: the command has died, was too slow or could not read its sign-in. Another call may well work. */
export class LostError extends Error {}

/** The fields before the sliders, which come last. Undefined until they are complete. */
export function beforeSliders(text: string): unknown {
  const at = text.search(/[\]"]\s*,\s*"sliders"\s*:/);
  if (at < 0) return undefined;
  // The same characters inside a string leave something that is no JSON.
  try { return JSON.parse(text.slice(0, at + 1) + "}"); } catch { return undefined; }
}

class ClaudeProcess implements Talk {
  private readonly child: ChildProcessWithoutNullStreams;
  private rest = "";
  private errors = "";
  private waiting?: { done(r: Reply): void; fail(e: Error): void; from: number; text: string; draft?: (value: unknown) => void };
  private dead?: Error;
  private resetsAt?: number;
  private window?: number;
  readonly born = performance.now();

  constructor(s: Setup) {
    // It runs in an empty place, so that no project's files or settings end up in the request.
    const cwd = join(tmpdir(), "threert-empty");
    mkdirSync(cwd, { recursive: true });
    this.child = spawn("claude", ["-p", "--model", s.model, "--effort", s.effort, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--json-schema", JSON.stringify(s.schema), "--system-prompt", s.system, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence"],
      { cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.setEncoding("utf8").on("data", (d: string) => {
      const lines = (this.rest + d).split("\n");
      this.rest = lines.pop()!;
      for (const line of lines) if (line.trim()) this.read(line);
    });
    this.child.stderr.setEncoding("utf8").on("data", (d: string) => { this.errors = (this.errors + d).slice(-2000); });
    this.child.stdin.on("error", () => {});
    this.child.on("error", e => this.end(new LostError(`The claude command can't be started: ${e.message}`)));
    this.child.on("exit", code => this.end(new LostError(`The model stopped without an answer (code ${code}). ${this.errors.trim().split("\n").at(-1) ?? ""}`.trim())));
  }

  get alive() { return !this.dead; }

  private end(e: Error) { this.dead ??= e; this.waiting?.fail(this.dead); this.waiting = undefined; }

  private read(line: string) {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === "rate_limit_event") {
      this.window = m.rate_limit_info?.unifiedWindows?.five_hour?.utilization;
      if (m.rate_limit_info?.status === "rejected") this.resetsAt = m.rate_limit_info.resetsAt;
    }
    const part = m.type === "stream_event" && m.event?.delta?.partial_json;
    if (part && this.waiting?.draft) {
      const w = this.waiting, value = (w.text += part, beforeSliders(w.text));
      if (value) { w.draft!(value); w.draft = undefined; }
    }
    if (m.type !== "result" || !this.waiting) return;
    const { done, fail, from } = this.waiting;
    this.waiting = undefined;
    if (m.is_error || m.structured_output === undefined) {
      const text = String(m.result ?? m.errors?.[0] ?? m.subtype ?? "no answer");
      fail(this.resetsAt || /limit/i.test(text) ? new LimitError(`The model's usage limit is reached: ${text}`, this.resetsAt) : new LostError(/not logged in/i.test(text) ? "The claude command could not read its sign-in. Try again. If that does not help, start claude in a terminal and sign in." : `The model gave no usable answer: ${text.slice(0, 200)}`));
      return;
    }
    done({ value: m.structured_output, ms: performance.now() - from, inputTokens: (m.usage?.input_tokens ?? 0) + (m.usage?.cache_creation_input_tokens ?? 0) + (m.usage?.cache_read_input_tokens ?? 0),
      outputTokens: m.usage?.output_tokens, thinkingTokens: m.usage?.output_tokens_details?.thinking_tokens, window: this.window });
  }

  ask(content: string | object[], draft?: (value: unknown) => void, limit = 60000): Promise<Reply> {
    if (this.dead) return Promise.reject(this.dead);
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { this.end(new LostError(`The model did not answer within ${limit / 1000} seconds. Try again.`)); this.close(); }, limit);
      const stop = <T>(f: (v: T) => void) => (v: T) => { clearTimeout(timer); f(v); };
      this.waiting = { done: stop(done), fail: stop(fail), from: performance.now(), text: "", draft };
      this.child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
    });
  }

  close() { this.child.stdin.end(); this.child.kill(); }
}

/** Keeps processes started ahead of time: starting one takes longer than most answers. Each serves one note. */
export class Claude implements Model {
  private readonly setup: Setup;
  private readonly spare: number;
  private ready: ClaudeProcess[] = [];
  private closed = false;
  constructor(setup: Setup, spare = 2) { this.setup = setup; this.spare = spare; }

  warm() {
    // One that has waited for long may have lost its connection.
    for (const p of this.ready) if (!p.alive || performance.now() - p.born > 20 * 60000) p.close();
    this.ready = this.ready.filter(p => p.alive && performance.now() - p.born <= 20 * 60000);
    while (!this.closed && this.ready.length < this.spare) this.ready.push(new ClaudeProcess(this.setup));
  }

  /** Resolves when the next processes have been up for a while, as they have when a player finishes typing. */
  async rested(ms: number, count = 1) {
    this.warm();
    while (!this.ready[count - 1] || performance.now() - this.ready[count - 1].born < ms) { await new Promise(r => setTimeout(r, 50)); this.warm(); }
  }

  open(fresh = false): Talk {
    this.warm();
    const mine = (fresh ? undefined : this.ready.shift()) ?? new ClaudeProcess(this.setup);
    this.warm();
    return mine;
  }

  close() { this.closed = true; for (const p of this.ready) p.close(); this.ready = []; }
}

/** Answers from a list, for tests: the note picks one. After the player's first answer it is that of "<note> +1". */
export class Recorded implements Model {
  private readonly replies: Record<string, unknown[]>;
  private readonly slow: number | (() => Promise<unknown>);
  /** `slow`: milliseconds from the operations to the end of an answer, or what to wait for. */
  constructor(replies: Record<string, unknown[]>, slow: number | (() => Promise<unknown>) = 1) { this.replies = replies; this.slow = slow; }
  open(): Talk {
    let left: unknown[] | undefined;
    return {
      ask: (content, draft) => {
        const lines = String(content).split("\n"), at = lines.findLastIndex(l => l.startsWith("Note: ")), rounds = lines.slice(at).filter(l => l.startsWith("Player")).length;
        left ??= [...this.replies[lines[at]?.slice(6) + (rounds ? ` +${rounds}` : "")] ?? []];
        const value = left.shift();
        if (value instanceof Error || value === undefined) return Promise.reject(value ?? new LostError("The model did not answer within 60 seconds. Try again."));
        const early = draft && beforeSliders(JSON.stringify(value));
        if (early) draft(early);
        const { slow } = this;
        return (typeof slow === "number" ? new Promise(done => setTimeout(done, slow)) : slow()).then(() => ({ value, ms: 1 }));
      },
      close() {},
    };
  }
  close() {}
}
