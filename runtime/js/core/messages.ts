// Messages: a page to itself (`postMessage`), the two ports of a channel, and all channels of a name. What is sent is a
// copy made at once (clone.ts), and each message arrives in a turn of its own.
import { copy, deserialize, HELD, serialize } from "./clone.ts";
import { defineHandlers, DOMExceptionImpl as DOMException, EventTarget, MessageEvent } from "./events.ts";
import { setTimeout } from "./timers.ts";
import { URL } from "./web.ts";

const g = globalThis as any;

const needsOne = (what: string, there: number) => {
  if (!there) throw new TypeError(`Failed to execute '${what}': 1 argument required, but only 0 present.`);
};

/** What is named to be handed over, as a list or in `{ transfer }`. */
function transferred(options: any): readonly unknown[] {
  if (options === undefined || options === null) return [];
  if (typeof options !== "object" && typeof options !== "function") throw new TypeError("The provided value cannot be converted to a sequence.");
  return [...(Symbol.iterator in options ? options : options.transfer ?? [])];
}

/** What arrives of a message, and the ports that were handed over with it. */
function sent(message: unknown, transfer: readonly unknown[]) {
  if (!transfer.length) return { data: copy(message), ports: [] };
  const parts = serialize(message, transfer), ports = parts.held.map(end => new MessagePort(end as End));
  return { data: deserialize(parts, ports), ports };
}

export function structuredClone<T>(value: T, options?: StructuredSerializeOptions): T {
  needsOne("structuredClone' on 'Window", arguments.length);
  return sent(value, [...options?.transfer ?? []]).data;
}

/** One end of a channel. A port that is handed over leaves its end, with what has not been read, to a new one. */
class End {
  far: End | null = null;
  port: MessagePort | null = null;
  private waiting: ReturnType<typeof sent>[] = [];

  arrives(message: ReturnType<typeof sent>) {
    this.waiting.push(message);
    if (this.port) this.later();
  }
  read(port: MessagePort) {
    this.port = port;
    for (const _ of this.waiting) this.later();
  }
  close() {
    if (this.far) this.far.far = null;
    this.far = this.port = null;
    this.waiting = [];
  }
  private later() {
    setTimeout(() => {
      const { port } = this;
      if (port?.[HELD] !== this || !this.waiting.length) return;
      port.dispatchEvent(new MessageEvent("message", this.waiting.shift()));
    }, 0);
  }
}

export class MessagePort extends EventTarget {
  /** @internal */ [HELD]: End | null;
  declare onmessage: ((e: MessageEvent) => void) | null;
  declare onmessageerror: ((e: MessageEvent) => void) | null;
  /** @internal */ constructor(end: End) {
    super();
    if (!(end instanceof End)) throw new TypeError("Failed to construct 'MessagePort': Illegal constructor");
    this[HELD] = end;
  }
  postMessage(message: any, options?: Transferable[] | StructuredSerializeOptions) {
    needsOne("postMessage' on 'MessagePort", arguments.length);
    const transfer = transferred(options), far = this[HELD]?.far;
    if (transfer.includes(this)) throw new DOMException("A port cannot be sent through itself.", "DataCloneError");
    const goes = sent(message, transfer);
    // (With the other end among what it sends, nobody is left to read it.)
    if (far && !goes.ports.some(port => port[HELD] === far)) far.arrives(goes);
  }
  start() { const end = this[HELD]; if (end && end.port !== this) end.read(this); }
  close() { this[HELD]?.close(); }
  get [Symbol.toStringTag]() { return "MessagePort"; }
}
defineHandlers(MessagePort.prototype, ["message", "messageerror"]);
{
  // Setting it is asking for the messages; one who only listens has to call `start`.
  const { get, set } = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")!;
  Object.defineProperty(MessagePort.prototype, "onmessage", { get, set(this: MessagePort, value) { set!.call(this, value); this.start(); }, enumerable: true, configurable: true });
}

export class MessageChannel {
  readonly port1: MessagePort;
  readonly port2: MessagePort;
  constructor() {
    const one = new End(), two = new End();
    one.far = two;
    two.far = one;
    this.port1 = new MessagePort(one);
    this.port2 = new MessagePort(two);
  }
  get [Symbol.toStringTag]() { return "MessageChannel"; }
}

const names = new Map<string, Set<BroadcastChannel>>();
export class BroadcastChannel extends EventTarget {
  readonly name: string;
  declare onmessage: ((e: MessageEvent) => void) | null;
  declare onmessageerror: ((e: MessageEvent) => void) | null;
  constructor(name: string) {
    super();
    if (!arguments.length) throw new TypeError("Failed to construct 'BroadcastChannel': 1 argument required, but only 0 present.");
    this.name = String(name);
    if (!names.has(this.name)) names.set(this.name, new Set());
    names.get(this.name)!.add(this);
  }
  postMessage(message: any) {
    needsOne("postMessage' on 'BroadcastChannel", arguments.length);
    const same = names.get(this.name);
    if (!same?.has(this)) throw new DOMException("Channel is closed", "InvalidStateError");
    const { origin } = g.location, data = copy(message);
    for (const channel of same) {
      if (channel === this) continue;
      const own = copy(data);
      setTimeout(() => { if (names.get(this.name)?.has(channel)) channel.dispatchEvent(new MessageEvent("message", { data: own, origin })); }, 0);
    }
  }
  close() {
    const same = names.get(this.name);
    same?.delete(this);
    if (!same?.size) names.delete(this.name);
  }
  get [Symbol.toStringTag]() { return "BroadcastChannel"; }
}
defineHandlers(BroadcastChannel.prototype, ["message", "messageerror"]);

/** `window.postMessage(message, targetOrigin, transfer)` or `(message, { targetOrigin, transfer })`. */
export function postMessage(message: any, target?: any, transfer?: Transferable[]) {
  needsOne("postMessage' on 'Window", arguments.length);
  const { origin } = g.location;
  const options = arguments.length < 3 && (target === undefined || target === null || typeof target === "object");
  const said = String(options ? target?.targetOrigin ?? "/" : target);
  let meant = said === "*" || said === "/";
  if (!meant) {
    try { meant = new URL(said).origin === origin; }
    catch { throw new DOMException(`Failed to execute 'postMessage' on 'Window': Invalid target origin '${said}' in a call to 'postMessage'.`, "SyntaxError"); }
  }
  const arrives = sent(message, transferred(options ? target : transfer));
  if (meant) setTimeout(() => g.dispatchEvent(new MessageEvent("message", { ...arrives, origin, source: g })), 0);
}
