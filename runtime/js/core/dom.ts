// A small DOM for three.js-style pages on a native surface.
//
// `document.body`, `documentElement` and `head` exist, and elements keep their tree, attributes,
// style and listeners, so the usual page code (`document.body.appendChild(renderer.domElement)`,
// OrbitControls, loaders) runs unchanged. Elements draw nothing: a page's UI is PocketJS's.
//
// <canvas> is a real surface: "2d" is Canvas 2D, "webgpu" a WebGPU canvas. **The screen** is the
// first canvas that asks for a "webgpu" context while it is in the document, or, if no canvas is
// in the document by then, the first one that asks at all. It renders into the window, its CSS
// size is the viewport, and touch and mouse input is dispatched to it (input.ts).
//
// <img> loads through `surfaces.loadImage` (fetch + native decode), so TextureLoader works.
import { DOMExceptionImpl, Event, EventTarget } from "./events.ts";
import { surfaces, type CanvasHost, type ImageHost } from "../shared/surfaces.ts";
import { viewport } from "./window.ts";

const g = globalThis as any;

// ---------------------------------------------------------------- style, classList

const camel = (k: string) => k.startsWith("--") ? k : k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());

export class CSSStyleDeclaration {
  [k: string]: any;
  setProperty(k: string, v: unknown) { this[camel(String(k))] = v == null ? "" : String(v); }
  getPropertyValue(k: string) { const v = this[camel(String(k))]; return typeof v === "string" ? v : ""; }
  removeProperty(k: string) { const c = camel(String(k)); const v = this.getPropertyValue(c); delete this[c]; return v; }
  get cssText() {
    return Object.keys(this).filter((k) => typeof this[k] === "string" && this[k] !== "").map((k) => `${kebab(k)}: ${this[k]};`).join(" ");
  }
  set cssText(v: string) {
    for (const k of Object.keys(this)) delete this[k];
    for (const decl of String(v).split(";")) {
      const i = decl.indexOf(":");
      if (i > 0) this.setProperty(decl.slice(0, i).trim(), decl.slice(i + 1).trim());
    }
  }
}

class DOMTokenList {
  constructor(private el: Element) {}
  private get list() { return this.el.className.split(/\s+/).filter(Boolean); }
  private set list(v: string[]) { this.el.className = v.join(" "); }
  get length() { return this.list.length; }
  item(i: number) { return this.list[i] ?? null; }
  contains(t: string) { return this.list.includes(t); }
  add(...ts: string[]) { const l = this.list; for (const t of ts) if (!l.includes(t)) l.push(t); this.list = l; }
  remove(...ts: string[]) { this.list = this.list.filter((t) => !ts.includes(t)); }
  toggle(t: string, force?: boolean) {
    const has = this.contains(t);
    const want = force ?? !has;
    if (want && !has) this.add(t);
    if (!want && has) this.remove(t);
    return want;
  }
  replace(a: string, b: string) { if (!this.contains(a)) return false; this.list = this.list.map((t) => (t === a ? b : t)); return true; }
  toString() { return this.el.className; }
  [Symbol.iterator]() { return this.list[Symbol.iterator](); }
}

// ---------------------------------------------------------------- nodes

const warned = new Set<string>();
function warnOnce(key: string, msg: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(msg);
}

export class Node extends EventTarget {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly DOCUMENT_NODE = 9;
  readonly nodeType: number = 1;
  parentNode: Node | null = null;
  readonly childNodes: Node[] = [];
  /** @internal */ _text = "";

  get parentElement(): Element | null { return this.parentNode instanceof Element ? this.parentNode : null; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): Node | null { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) + 1] ?? null : null; }
  get previousSibling(): Node | null { const p = this.parentNode; return p ? p.childNodes[p.childNodes.indexOf(this) - 1] ?? null : null; }
  get isConnected(): boolean {
    for (let n: Node | null = this; n; n = n.parentNode) if (n === doc) return true;
    return false;
  }
  get ownerDocument() { return doc; }
  getRootNode(): Node {
    let n: Node = this;
    while (n.parentNode) n = n.parentNode;
    return n;
  }
  hasChildNodes() { return this.childNodes.length > 0; }
  contains(n: Node | null) {
    for (; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  appendChild<T extends Node>(child: T): T { return this.insertBefore(child, null); }
  insertBefore<T extends Node>(child: T, ref: Node | null): T {
    if (!(child instanceof Node)) throw new TypeError("Failed to execute 'appendChild' on 'Node': parameter 1 is not of type 'Node'.");
    if (child.contains(this)) throw new DOMExceptionImpl("The new child element contains the parent.", "HierarchyRequestError");
    child.parentNode?.removeChild(child);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(child);
    else this.childNodes.splice(i, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends Node>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i < 0) throw new DOMExceptionImpl("The node to be removed is not a child of this node.", "NotFoundError");
    this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  replaceChild<T extends Node>(child: Node, old: T): T { this.insertBefore(child, old); return this.removeChild(old); }
  remove() { this.parentNode?.removeChild(this); }
  append(...nodes: (Node | string)[]) { for (const n of nodes) this.appendChild(typeof n === "string" ? doc.createTextNode(n) : n); }
  prepend(...nodes: (Node | string)[]) { const first = this.firstChild; for (const n of nodes) this.insertBefore(typeof n === "string" ? doc.createTextNode(n) : n, first); }
  get textContent(): string { return this.nodeType === 3 ? this._text : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v: string) {
    for (const c of this.childNodes.slice()) this.removeChild(c);
    if (this.nodeType === 3) this._text = String(v ?? "");
    else if (v) this.appendChild(doc.createTextNode(String(v)));
  }
  get nodeName(): string { return this instanceof Element ? this.tagName : this.nodeType === 3 ? "#text" : "#document"; }
  cloneNode(): Node { throw new DOMExceptionImpl("cloneNode is not supported in this runtime", "NotSupportedError"); }
  /** events go up the tree, then from the document to the window */
  override _eventParent(_e: Event): EventTarget | null { return this.parentNode ?? ((this as Node) === doc ? g : null); }
}

export class Text extends Node {
  override readonly nodeType: number = 3;
  constructor(text = "") { super(); this._text = String(text); }
  get data() { return this._text; }
  set data(v: string) { this._text = String(v); }
  get nodeValue() { return this._text; }
}

let pointerCaptures = new Map<number, Element>();
/** input.ts: the element that captured `pointerId`, if any */
export function captureTarget(pointerId: number) { return pointerCaptures.get(pointerId) ?? null; }
export function releaseCapture(pointerId: number) { pointerCaptures.delete(pointerId); }

function matches(el: Element, sel: string): boolean {
  const s = sel.trim();
  if (s === "*") return true;
  if (s.startsWith("#")) return el.id === s.slice(1);
  if (s.startsWith(".")) return el.classList.contains(s.slice(1));
  const m = /^([a-z0-9-]+)?(?:#([\w-]+))?((?:\.[\w-]+)*)$/i.exec(s);
  if (!m) return false;
  if (m[1] && el.localName !== m[1].toLowerCase()) return false;
  if (m[2] && el.id !== m[2]) return false;
  if (m[3]) for (const c of m[3].split(".").filter(Boolean)) if (!el.classList.contains(c)) return false;
  return true;
}
function* descendants(n: Node): Generator<Element> {
  for (const c of n.childNodes) {
    if (c instanceof Element) yield c;
    yield* descendants(c);
  }
}

export class Element extends Node {
  readonly localName: string;
  readonly namespaceURI: string;
  id = "";
  className = "";
  readonly style = new CSSStyleDeclaration();
  readonly dataset: Record<string, string> = {};
  tabIndex = -1;
  scrollTop = 0; scrollLeft = 0;
  /** @internal */ _attrs = new Map<string, string>();
  /** @internal */ _classList: DOMTokenList | null = null;

  constructor(tag: string, ns = "http://www.w3.org/1999/xhtml") {
    super();
    this.localName = String(tag).toLowerCase();
    this.namespaceURI = ns;
  }
  get tagName() { return this.localName.toUpperCase(); }
  get classList() { return (this._classList ??= new DOMTokenList(this)); }
  get children() { return this.childNodes.filter((c): c is Element => c instanceof Element); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }

  setAttribute(k: string, v: unknown) {
    const key = String(k).toLowerCase(), val = String(v);
    this._attrs.set(key, val);
    if (key === "id") this.id = val;
    else if (key === "class") this.className = val;
    else if (key === "style") this.style.cssText = val;
    else if (key === "width" || key === "height") (this as any)[key] = Number(val) || 0;
    else if (key.startsWith("data-")) this.dataset[camel(key.slice(5))] = val;
  }
  getAttribute(k: string) {
    const key = String(k).toLowerCase();
    if (key === "id") return this.id || null;
    if (key === "class") return this.className || null;
    return this._attrs.get(key) ?? null;
  }
  removeAttribute(k: string) { this._attrs.delete(String(k).toLowerCase()); }
  hasAttribute(k: string) { return this.getAttribute(k) !== null; }
  toggleAttribute(k: string, force?: boolean) {
    const want = force ?? !this.hasAttribute(k);
    if (want) this.setAttribute(k, ""); else this.removeAttribute(k);
    return want;
  }

  querySelector(sel: string): Element | null {
    for (const el of descendants(this)) if (String(sel).split(",").some((s) => matches(el, s))) return el;
    return null;
  }
  querySelectorAll(sel: string): Element[] {
    const out: Element[] = [];
    for (const el of descendants(this)) if (String(sel).split(",").some((s) => matches(el, s))) out.push(el);
    return out;
  }
  getElementsByTagName(tag: string) { return this.querySelectorAll(String(tag)); }
  getElementsByClassName(c: string) { return this.querySelectorAll("." + c); }
  matches(sel: string) { return String(sel).split(",").some((s) => matches(this, s)); }
  closest(sel: string): Element | null {
    for (let el: Element | null = this; el; el = el.parentElement) if (el.matches(sel)) return el;
    return null;
  }

  /** CSS px size from the element's style (`width: 120px`), 0 otherwise; the screen and the root are the viewport */
  getBoundingClientRect() {
    let w = 0, h = 0;
    const self = this as Element;
    if (self === doc.documentElement || self === doc.body || self === screenCanvas) { w = viewport.width; h = viewport.height; }
    else { w = parseFloat(this.style.width) || (this as any).width / (viewport.dpr || 1) || 0; h = parseFloat(this.style.height) || (this as any).height / (viewport.dpr || 1) || 0; }
    return { x: 0, y: 0, left: 0, top: 0, width: w, height: h, right: w, bottom: h, toJSON() { return { x: 0, y: 0, width: w, height: h }; } };
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
  get clientWidth() { return this.getBoundingClientRect().width; }
  get clientHeight() { return this.getBoundingClientRect().height; }
  get offsetWidth() { return this.clientWidth; }
  get offsetHeight() { return this.clientHeight; }
  get offsetLeft() { return 0; }
  get offsetTop() { return 0; }
  get scrollWidth() { return this.clientWidth; }
  get scrollHeight() { return this.clientHeight; }

  focus() {
    if (doc._active === this) return;
    const prev = doc._active;
    doc._active = this;
    prev?.dispatchEvent(new g.FocusEvent("blur", { relatedTarget: this }));
    this.dispatchEvent(new g.FocusEvent("focus", { relatedTarget: prev }));
  }
  blur() {
    if (doc._active !== this) return;
    doc._active = null;
    this.dispatchEvent(new g.FocusEvent("blur"));
  }
  setPointerCapture(id: number) { pointerCaptures.set(id, this); }
  releasePointerCapture(id: number) { if (pointerCaptures.get(id) === this) pointerCaptures.delete(id); }
  hasPointerCapture(id: number) { return pointerCaptures.get(id) === this; }
  requestPointerLock() { return Promise.resolve(); }
  requestFullscreen() { return Promise.resolve(); }
  scrollIntoView() {}
  scrollTo() {}
  click() { this.dispatchEvent(new g.MouseEvent("click", { bubbles: true, cancelable: true })); }

  get innerHTML() { return this.textContent; }
  set innerHTML(v: string) {
    if (v) warnOnce("innerHTML", "[dom] HTML markup is not rendered in a ThreeRT app (use PocketJS for UI); innerHTML kept as text");
    this.textContent = String(v ?? "").replace(/<[^>]*>/g, "");
  }
  get innerText() { return this.textContent; }
  set innerText(v: string) { this.textContent = v; }
  insertAdjacentHTML() { warnOnce("insertAdjacentHTML", "[dom] HTML markup is not rendered in a ThreeRT app"); }
  insertAdjacentElement(where: string, el: Element) {
    if (where === "beforeend") return this.appendChild(el);
    if (where === "afterbegin") return this.insertBefore(el, this.firstChild);
    if (where === "beforebegin") return this.parentNode?.insertBefore(el, this) ?? null;
    if (where === "afterend") return this.parentNode?.insertBefore(el, this.nextSibling) ?? null;
    return null;
  }
}

export class HTMLElement extends Element {
  hidden = false;
  title = "";
  draggable = false;
  contentEditable = "inherit";
}
export class HTMLDivElement extends HTMLElement { constructor() { super("div"); } }
export class HTMLBodyElement extends HTMLElement { constructor() { super("body"); } }
export class HTMLHeadElement extends HTMLElement { constructor() { super("head"); } }
export class HTMLHtmlElement extends HTMLElement { constructor() { super("html"); } }

// ---------------------------------------------------------------- canvas

/** the canvas that renders into the window (see the header) */
let screenCanvas: HTMLCanvasElement | null = null;
/** input.ts: where input goes */
export function screenElement(): Element { return screenCanvas ?? firstCanvas(doc.body) ?? doc.body; }
function firstCanvas(n: Node): HTMLCanvasElement | null {
  for (const el of descendants(n)) if (el instanceof HTMLCanvasElement) return el;
  return null;
}

export class HTMLCanvasElement extends HTMLElement implements CanvasHost {
  /** @internal */ _w = 300;
  /** @internal */ _h = 150;
  /** @internal */ _sized = false;
  /** @internal */ _context: any = null;
  /** @internal */ _contextType = "";
  /** @internal */ _onResize: ((w: number, h: number) => void) | null = null;
  /** @internal */ _window: any = null;
  /** @internal set by the context modules (the UI engine draws by surface id; nothing to do here) */
  _setSurface(_kind: "2d" | "webgpu", _id: number) {}
  constructor() { super("canvas"); }

  get width() { return this._window ? this._window.width : this._w; }
  set width(v: number) {
    this._w = Math.max(0, Number(v) >>> 0); this._sized = true;
    if (this._window) this._window.width = this._w; else this._onResize?.(this._w, this._h);
  }
  get height() { return this._window ? this._window.height : this._h; }
  set height(v: number) {
    this._h = Math.max(0, Number(v) >>> 0); this._sized = true;
    if (this._window) this._window.height = this._h; else this._onResize?.(this._w, this._h);
  }

  getContext(type: string, attrs?: any) {
    const t = String(type);
    if (this._context) return this._contextType === t ? this._context : null;
    if (t === "webgpu" && !screenCanvas && g.__threertGpuCanvas && (this.isConnected || !firstCanvas(doc.body))) {
      // the screen: the window canvas renders into the host's frame texture
      const win = g.__threertGpuCanvas;
      if (this._sized) { win.width = this._w; win.height = this._h; }
      this._window = win;
      screenCanvas = this;
      this._context = win.getContext("webgpu");
      this._contextType = t;
      return this._context;
    }
    const factory = surfaces.contextFactories.get(t === "experimental-webgl" ? "webgl" : t);
    if (!factory) return null;
    this._context = factory(this, attrs ?? {});
    if (this._context) this._contextType = t;
    return this._context;
  }
  toDataURL(type?: string, quality?: number) {
    if (this._window) return this._window.toDataURL(type, quality);
    return surfaces.toDataURL ? surfaces.toDataURL(this, type, quality) : "data:,";
  }
  toBlob(cb: (b: any) => void, type?: string, quality?: number) {
    const url = this.toDataURL(type, quality);
    Promise.resolve().then(() => {
      const comma = url.indexOf(",");
      const mime = url.slice(5, url.indexOf(";")) || "image/png";
      const bin = g.atob(url.slice(comma + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      cb(typeof g.Blob === "function" ? new g.Blob([bytes], { type: mime }) : null);
    });
  }
  transferControlToOffscreen() {
    throw new DOMExceptionImpl("transferControlToOffscreen is not supported in this runtime", "NotSupportedError");
  }
  captureStream() { throw new DOMExceptionImpl("captureStream is not supported in this runtime", "NotSupportedError"); }
}

// ---------------------------------------------------------------- img

export class HTMLImageElement extends HTMLElement implements ImageHost {
  /** @internal */ _imageId = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  complete = true;
  crossOrigin: string | null = null;
  decoding = "auto";
  loading = "eager";
  alt = "";
  /** @internal */ _src = "";
  /** @internal */ _w = 0;
  /** @internal */ _h = 0;
  onload: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(width?: number, height?: number) {
    super("img");
    if (width !== undefined) this._w = width >>> 0;
    if (height !== undefined) this._h = height >>> 0;
  }
  get width() { return this._w || this.naturalWidth; }
  set width(v: number) { this._w = v >>> 0; }
  get height() { return this._h || this.naturalHeight; }
  set height(v: number) { this._h = v >>> 0; }
  get src() { return this._src; }
  set src(v: string) {
    this._src = String(v ?? "");
    this.complete = false;
    if (surfaces.loadImage) surfaces.loadImage(this, this._src);
    else Promise.resolve().then(() => this._failed());
  }
  get currentSrc() { return this._src; }
  /** @internal */ _loaded(id: number, w: number, h: number) {
    this._imageId = id; this.naturalWidth = w; this.naturalHeight = h; this.complete = true;
    const e = new Event("load");
    this.dispatchEvent(e);
    this.onload?.call(this, e);
  }
  /** @internal */ _failed() {
    this.complete = true;
    const e = new Event("error");
    this.dispatchEvent(e);
    this.onerror?.call(this, e);
  }
  decode(): Promise<void> {
    if (this.complete) return this._imageId ? Promise.resolve() : Promise.reject(new DOMExceptionImpl("The source image cannot be decoded.", "EncodingError"));
    return new Promise((res, rej) => {
      this.addEventListener("load", () => res(), { once: true });
      this.addEventListener("error", () => rej(new DOMExceptionImpl("The source image cannot be decoded.", "EncodingError")), { once: true });
    });
  }
}

// ---------------------------------------------------------------- document

export class Document extends Node {
  override readonly nodeType: number = 9;
  readonly documentElement = new HTMLHtmlElement();
  readonly head = new HTMLHeadElement();
  readonly body = new HTMLBodyElement();
  /** @internal */ _hidden = false;
  /** @internal */ _active: Element | null = null;
  /** @internal */ _focused = true;
  readonly readyState = "complete";
  readonly characterSet = "UTF-8";
  readonly compatMode = "CSS1Compat";
  readonly contentType = "text/html";
  readonly fullscreenEnabled = false;
  readonly fullscreenElement = null;
  readonly pointerLockElement = null;
  cookie = "";
  constructor() {
    super();
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }
  get defaultView() { return g; }
  get hidden() { return this._hidden; }
  get visibilityState() { return this._hidden ? "hidden" : "visible"; }
  get activeElement() { return this._active ?? this.body; }
  get title() { return g.__boot?.title ?? ""; }
  set title(_v: string) { /* the shell owns the title */ }
  get location() { return g.location; }
  get URL() { return g.location?.href ?? ""; }
  get referrer() { return ""; }
  get scrollingElement() { return this.documentElement; }
  hasFocus() { return this._focused; }
  createElement(tag: string): Element {
    const t = String(tag).toLowerCase();
    if (t === "canvas") return new HTMLCanvasElement();
    if (t === "img") return new HTMLImageElement();
    if (t === "div") return new HTMLDivElement();
    return new HTMLElement(t);
  }
  createElementNS(ns: string | null, tag: string): Element {
    const t = String(tag);
    if (!ns || ns === "http://www.w3.org/1999/xhtml") return this.createElement(t);
    return new Element(t, ns);
  }
  createTextNode(text: string) { return new Text(text); }
  createDocumentFragment() { return new HTMLElement("#fragment"); }
  createEvent(_kind: string) { return new Event(""); }
  getElementById(id: string) { return this.documentElement.querySelector("#" + id); }
  querySelector(sel: string) { return this.documentElement.matches(sel) ? this.documentElement : this.documentElement.querySelector(sel); }
  querySelectorAll(sel: string) { return this.documentElement.querySelectorAll(sel); }
  getElementsByTagName(tag: string) { return this.documentElement.getElementsByTagName(tag); }
  getElementsByClassName(c: string) { return this.documentElement.getElementsByClassName(c); }
  exitPointerLock() {}
  exitFullscreen() { return Promise.resolve(); }
}

export const doc = new Document();

/** what the global object gets */
export const globals = {
  Node, Text, Element, HTMLElement, HTMLDivElement, HTMLBodyElement, HTMLHeadElement, HTMLHtmlElement,
  HTMLCanvasElement, HTMLImageElement, Image: HTMLImageElement, Document, CSSStyleDeclaration,
};
