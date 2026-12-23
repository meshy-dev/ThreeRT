// The line to a game that runs in a browser's page: one stream of messages to it, and posts from it. One page at a time
// has it. The one that was opened last does.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { LINE } from "../live-edit/messages.ts";

export interface PageHost {
  /** A page starts. Returns what it has to know before its first picture. */
  hello(): string[];
  receive(line: string): void;
}

/** So much may come at once: the source file of a mesh that the game builds in code. */
const MOST = 256 * 1024 * 1024;

export class PageLine {
  private readonly host: PageHost;
  private page = "";
  private stream?: ServerResponse;
  /** What the page has not been sent yet, and what it may ask for again after a break. */
  private sent: string[] = [];

  constructor(host: PageHost) { this.host = host; }

  send(text: string) {
    this.sent.push(text);
    this.stream?.write(event(this.sent.length, text));
  }

  close() { this.stream?.end(); this.stream = undefined; }

  /** Answers a request, if it is one of the line's. */
  readonly on = (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = new URL(req.url ?? "/", "http://game");
    if (!url.pathname.startsWith(LINE)) return false;
    const end = (status: number, body = "", type = "text/plain") => { res.writeHead(status, { "content-type": type, "cache-control": "no-store" }).end(body); return true; };
    // Other sites can reach a server on this computer too.
    const site = req.headers["sec-fetch-site"], what = url.pathname.slice(LINE.length);
    if (site !== undefined && site !== "same-origin" && site !== "none") return end(403);
    if (what === "hello") {
      this.close();
      this.page = randomBytes(12).toString("hex");
      this.sent = [];
      return end(200, JSON.stringify({ page: this.page, messages: this.host.hello() }), "application/json");
    }
    const known = !!this.page && url.searchParams.get("page") === this.page;
    if (what === "events") {
      // With this answer a browser does not ask again.
      if (!known) return end(204);
      this.stream?.end();
      const stream = this.stream = res;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write("retry: 300\n\n");
      for (let i = Number(req.headers["last-event-id"] ?? 0); i < this.sent.length; i++) res.write(event(i + 1, this.sent[i]));
      res.on("close", () => { if (this.stream === stream) this.stream = undefined; });
      return true;
    }
    if (what !== "send" || req.method !== "POST") return end(404);
    if (!known) { req.resume(); return end(410); }
    const parts: Buffer[] = [], { page } = this;
    let size = 0;
    req.on("data", (part: Buffer) => { size += part.length; if (size > MOST) req.destroy(); else parts.push(part); });
    req.on("end", () => {
      end(204);
      if (page === this.page) for (const line of Buffer.concat(parts).toString("utf8").split("\n")) if (line) this.host.receive(line);
    });
    return true;
  };
}

const event = (id: number, text: string) => `id: ${id}\ndata: ${text}\n\n`;
