// The fingers that are the HUD's, as PocketJS wants them: once per frame, all that are down.
import type { Contact } from "pocketjs-web/wasm-ops.js";

export interface FingerEvent { type: string; pointerId: number; x: number; y: number }

export class Fingers {
  private readonly down = new Map<number, Contact>();
  private waiting: FingerEvent[] = [];

  add(e: FingerEvent): void { this.waiting.push(e); }
  cancel(): void { for (const pointerId of this.down.keys()) this.add({ type: "pointercancel", pointerId, x: 0, y: 0 }); }

  /** What happened since the last frame. A press has a frame of its own where it began: a finger that moved on at once, or left, would otherwise be somewhere else when a gesture first sees it. */
  take(): Contact[] {
    const began = new Set<number>(), gone: Contact[] = [], later: FingerEvent[] = [], used = new Set([...this.down.values()].map(c => c.id));
    for (const e of this.waiting) {
      if (began.has(e.pointerId)) { later.push(e); continue; }
      const finger = this.down.get(e.pointerId);
      if (e.type === "pointerdown") {
        let id = 0;
        // (An id that was lifted in this frame is not a new finger's until the next.)
        while (used.has(id)) id++;
        used.add(id);
        began.add(e.pointerId);
        this.down.set(e.pointerId, { surface: 0, id, x: e.x, y: e.y, cancelled: false });
      } else if (finger) {
        if (e.type === "pointermove") { finger.x = e.x; finger.y = e.y; continue; }
        this.down.delete(e.pointerId);
        if (e.type === "pointercancel") gone.push({ ...finger, cancelled: true });
      }
    }
    this.waiting = later;
    return [...this.down.values()].map(c => ({ ...c })).concat(gone);
  }
}
