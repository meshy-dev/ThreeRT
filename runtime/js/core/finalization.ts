// FinalizationRegistry on hosts where the engine never says that something is gone.
//
// JavaScriptCore calls back from its deferred-work timer, which runs on a run loop of the platform. Hosts on Windows
// have none (runtime/crates/jsc/src/lib.rs, `collect`), and on a Mac the loop without a window never turns the one of the
// system: no callback ever comes, and what is only released that way is never released: each texture view, bind group,
// pipeline and render bundle the page has dropped. Everything else the collector does there as elsewhere.
//
// So there the page looks itself, a few objects after each frame. It must be installed before any other module makes
// a registry.

interface Cell { target: WeakRef<object> | null; held: unknown; at: number }

/** Each frame looks at this share of a registry's objects, so that a round takes four seconds at 60 Hz ... */
const ROUND = 240;
/** ... and at no fewer than this. */
const SLICE = 32;

const registries: WeakRef<PageFinalizationRegistry>[] = [];

/** A FinalizationRegistry whose objects the page looks at. */
export class PageFinalizationRegistry {
  private readonly cells: Cell[] = [];
  private readonly tokens = new WeakMap<object, Cell[]>();
  private next = 0;
  private readonly callback: (held: unknown) => void;

  constructor(callback: (held: unknown) => void) {
    if (typeof callback !== "function") throw new TypeError("FinalizationRegistry: cleanup must be callable");
    this.callback = callback;
    // (Only weakly: a registry that the page dropped goes, and its callbacks with it.)
    registries.push(new WeakRef(this));
  }
  get [Symbol.toStringTag]() { return "FinalizationRegistry"; }

  register(target: object, held: unknown, token?: object) {
    if (target === held) throw new TypeError("FinalizationRegistry.register: target and holdings must not be same");
    const cell: Cell = { target: new WeakRef(target), held, at: this.cells.length };
    if (token) {
      const known = this.tokens.get(token);
      if (known) known.push(cell); else this.tokens.set(token, [cell]);
    }
    this.cells.push(cell);
  }

  unregister(token: object): boolean {
    const known = this.tokens.get(token);
    if (!known) return false;
    this.tokens.delete(token);
    let any = false;
    for (const cell of known) if (cell.target) { this.remove(cell); any = true; }
    return any;
  }

  private remove(cell: Cell) {
    const last = this.cells.pop()!;
    if (last !== cell) { this.cells[cell.at] = last; last.at = cell.at; }
    cell.target = null;
  }

  /** @internal Looks at the next of its objects. */
  look() {
    let left = Math.min(this.cells.length, Math.max(SLICE, Math.ceil(this.cells.length / ROUND)));
    for (; left > 0 && this.cells.length; left--) {
      if (this.next >= this.cells.length) this.next = 0;
      const cell = this.cells[this.next];
      if (cell.target!.deref()) { this.next++; continue; }
      this.remove(cell);
      try { this.callback(cell.held); } catch (e) { console.error(e); }
    }
  }
}

/** After each frame (runtime/js/core/timers.ts). */
export function finalize() {
  for (let i = registries.length - 1; i >= 0; i--) {
    const registry = registries[i].deref();
    if (registry) registry.look(); else { registries[i] = registries[registries.length - 1]; registries.pop(); }
  }
}

const g = globalThis as { FinalizationRegistry?: unknown; __boot?: { platform?: string } };
// (V8 is told by its hosts to run what waits. Its stacks begin their lines with "at".)
/** Whether the page looks itself. */
export const looks = (g.__boot?.platform === "windows" || g.__boot?.platform === "macos") && typeof WeakRef === "function" && !/^\s*at /m.test(String(new Error().stack));
if (looks) Object.defineProperty(g, "FinalizationRegistry", { value: PageFinalizationRegistry, writable: true, configurable: true });
