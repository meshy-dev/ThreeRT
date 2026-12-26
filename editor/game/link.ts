// The line between the game and the tool that started it. On the desktop host the game talks through its log,
// and the tool answers with small numbered files that the game looks for on every frame, so nothing of it goes through
// the network, which is the game's. A page talks to the server that it came from.
import { realNow, realTimeout } from "./clock.ts";
import { LINE, messageFile, type ToGame, type ToTool } from "./messages.ts";

interface Host { log(level: string, text: string): void; readAsset?(id: string): ArrayBuffer | Uint8Array | string }
const host = () => (globalThis as unknown as { __native?: { sys?: Host } }).__native?.sys;

/** How long a desktop game waits for its first message, in milliseconds. */
const PATIENCE = 10000;

export class Link {
  onMessage: (m: ToGame) => void = () => {};
  /** Nothing gets through any more. */
  onLost: (why: string) => void = () => {};
  private next = 0;
  private readonly id = Date.now() % 2 ** 32;
  private readonly first: string[] = [];
  private readonly page = host()?.readAsset || typeof EventSource === "undefined" ? undefined : new PageLine(why => this.onLost(why));

  constructor() {
    if (!host()?.readAsset) return;
    // The game's first picture has the saved edits in it, so it waits for them.
    this.send({ t: "hello", page: this.id });
    for (const end = realNow() + PATIENCE; !this.first.length && realNow() < end;) this.first.push(...this.read());
  }

  /** Not through console.log: a game may turn that off. */
  send(m: ToTool) { if (this.page) this.page.send(JSON.stringify(m)); else host()?.log("log", "@live " + JSON.stringify(m)); }

  /** Takes every message that has arrived. */
  poll() {
    for (const text of (this.page?.inbox ?? this.first).splice(0)) this.onMessage(JSON.parse(text) as ToGame);
    if (!this.page) for (const text of this.read()) this.onMessage(JSON.parse(text) as ToGame);
  }

  /** The messages that the tool has left for this page since the last look. */
  private *read() {
    for (;;) {
      let data: ArrayBuffer | Uint8Array | string | undefined;
      try { data = host()?.readAsset?.(messageFile(this.next, this.id)); } catch { return; }
      if (data === undefined) return;
      if (++this.next % 100 === 0) this.send({ t: "read", count: this.next });
      yield typeof data === "string" ? data : new TextDecoder().decode(data);
    }
  }
}

class PageLine {
  readonly inbox: string[];
  private readonly id: string;
  private readonly lost: (why: string) => void;
  private readonly outbox: string[] = [];
  private busy = false;
  private over = false;

  constructor(lost: (why: string) => void) {
    this.lost = lost;
    // The game's first picture has the saved edits in it, so it waits for them.
    const ask = new XMLHttpRequest();
    ask.open("GET", LINE + "hello", false);
    ask.send();
    const { page, messages } = JSON.parse(ask.responseText) as { page: string; messages: string[] };
    this.id = "?page=" + page;
    this.inbox = messages;
    const stream = new EventSource(LINE + "events" + this.id);
    stream.onmessage = e => { this.inbox.push(e.data as string); };
    stream.onerror = () => { if (stream.readyState === EventSource.CLOSED) this.end("This page is no longer connected, because the game has been opened again. Edits made here are not saved."); };
  }

  private end(why: string) { if (!this.over) { this.over = true; this.lost(why); } }

  /** In the order they were sent. */
  send(text: string) {
    this.outbox.push(text);
    if (!this.busy && !this.over) void this.flush();
  }

  private async flush() {
    this.busy = true;
    for (let tries = 0; this.outbox.length && !this.over;) {
      const lines = this.outbox.splice(0);
      const status = await fetch(LINE + "send" + this.id, { method: "POST", body: lines.join("\n") }).then(r => r.status, () => 0);
      if (status === 204) { tries = 0; continue; }
      this.outbox.unshift(...lines);
      if (status || ++tries === 6) this.end("threert edit does not answer any more. Edits made here are not saved.");
      else await new Promise<void>(done => realTimeout(done, 500));
    }
    this.busy = false;
  }
}
