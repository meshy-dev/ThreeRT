// The JS/native boundary transmits only changes. A slot survives reordering,
// and its number also addresses the surface table in the hit shader.
export const RAY_STRIDE = 21;
export const RAY_REBOUND = 1 << 30;
const REMOVE = 0x8000_0000;
const DEFORMING = 1 << 29;
// Older runtimes return only commands. Newer ones include per-scene counters.
type BuildResult = number | readonly [
  commands: number, refits: number, live: number, topRefit: boolean,
  qualityRebuilds?: number, sampled?: number,
];
const MAX = 1 << 20;

export class RayUpdates {
  private readonly slots = new Map<number, number>();
  private readonly free: number[] = [];
  private previous = new Uint32Array(32 * RAY_STRIDE);
  private seen = new Uint32Array(32);
  private words = new Uint32Array(32 * RAY_STRIDE);
  private floats = new Float32Array(this.words.buffer);
  // Additional ranges are present only for changed grouped, clipped or
  // alpha-tested meshes. A triple is (first element, element count, flags).
  private readonly layouts = new Map<number, Uint32Array>();
  private readonly changed = new Map<number, Uint32Array>();
  private sectionScratch = new Uint32Array(0);
  private count = 0;
  private high = 0;
  private frame = 0;
  private visited = 0;
  version = 0;
  changes = 0;
  refits = 0;
  qualityRebuilds = 0;
  sampled = 0;
  live = 0;
  topRefit = false;

  begin() {
    this.count = this.visited = 0;
    this.changed.clear();
    if (++this.frame === 0xffff_ffff) { this.seen.fill(0); this.frame = 1; }
  }

  private visit(slot: number) {
    if (this.seen[slot] === this.frame) throw new Error("Duplicate ray instance");
    this.seen[slot] = this.frame;
    this.visited++;
  }

  // Only a slot from the last successful build may be carried forward.
  // Membership still matters when a different object leaves the scene.
  retain(slot: number) {
    if (!this.previous[slot * RAY_STRIDE + 1]) throw new Error("Uncommitted ray instance");
    this.visit(slot);
  }

  // Runs are contiguous in the source mesh, not necessarily in the TLAS.
  // Keep the same membership and duplicate checks as individual visits.
  // The highest visited slot also bounds the unchanged surface rows.
  retainRange(slots: Int32Array, start: number, end: number) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > slots.length)
      throw new RangeError("Invalid ray instance range");
    let highest = -1;
    for (let i = start; i < end; i++) {
      const slot = slots[i];
      this.retain(slot);
      highest = Math.max(highest, slot);
    }
    return highest;
  }

  private reserve() {
    if (this.count === this.words.length) {
      const words = new Uint32Array(this.words.length * 2);
      words.set(this.words);
      this.words = words;
      this.floats = new Float32Array(words.buffer);
    }
  }

  add(key: number, position: number, vertices: number, positionVersion: number,
      index: number, indices: number, indexSize: number, indexVersion: number,
      mask: number, world: ArrayLike<number>, sections?: Uint32Array, deforming = false): number {
    let slot = this.slots.get(key);
    if (slot === undefined) {
      if (this.high >= MAX && !this.free.length) throw new RangeError("Ray scene too large");
      slot = this.free.pop() ?? this.high++;
      this.slots.set(key, slot);
      if (slot === this.seen.length) {
        const prior = new Uint32Array(this.previous.length * 2);
        prior.set(this.previous);
        this.previous = prior;
        const seen = new Uint32Array(this.seen.length * 2);
        seen.set(this.seen);
        this.seen = seen;
      }
    }
    this.visit(slot);

    this.reserve();
    const i = this.count, w = this.words;
    w[i] = deforming ? slot | DEFORMING : slot;
    w[i + 1] = position; w[i + 2] = vertices; w[i + 3] = positionVersion;
    w[i + 4] = index; w[i + 5] = indices; w[i + 6] = indexSize; w[i + 7] = indexVersion;
    w[i + 8] = mask;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 4; col++) this.floats[i + 9 + row * 4 + col] = world[col * 4 + row];
    }
    const base = slot * RAY_STRIDE;
    const layout = sections?.length ? sections : undefined;
    const old = this.layouts.size ? this.layouts.get(slot) : undefined;
    let dirty = this.previous[base] !== w[i] || old !== layout && (!old || !layout || old.length !== layout.length ||
      old.some((word, j) => word !== layout[j]));
    for (let j = 1; !dirty && j < RAY_STRIDE; j++) dirty = this.previous[base + j] !== w[i + j];
    if (dirty) {
      if (layout) {
        if (layout.length % 3) throw new Error("Expected complete ray sections");
        this.changed.set(slot, layout.slice());
      }
      this.count += RAY_STRIDE;
    }
    return slot;
  }

  private sections() {
    if (!this.changed.size) return;
    let length = 0;
    for (const values of this.changed.values()) length += values.length + 2;
    if (length > this.sectionScratch.length) {
      let cap = Math.max(64, this.sectionScratch.length);
      while (cap < length) cap *= 2;
      this.sectionScratch = new Uint32Array(cap);
    }
    const detail = this.sectionScratch;
    let pos = 0;
    for (const [slot, values] of this.changed) {
      detail[pos++] = slot;
      detail[pos++] = values.length / 3;
      detail.set(values, pos);
      pos += values.length;
    }
    return detail.subarray(0, length);
  }

  build(send: (data: Uint32Array, length: number, sections?: Uint32Array) => BuildResult): number {
    // Publish changes only when the native build succeeds. An abandoned
    // gather or a rejected transaction must be retried in full next frame.
    const removed: number[] = [];
    if (this.visited < this.slots.size) for (const [key, slot] of this.slots) {
      if (this.seen[slot] === this.frame) continue;
      removed.push(key);
      if (!this.previous[slot * RAY_STRIDE + 1]) continue;
      this.reserve();
      this.words.fill(0, this.count, this.count + RAY_STRIDE);
      this.words[this.count] = slot | REMOVE;
      this.count += RAY_STRIDE;
    }
    this.changes = this.count / RAY_STRIDE;
    const report = this.count ? send(this.words, this.count, this.sections()) : 0;
    const result = typeof report === "number" ? report : report[0];
    this.refits = typeof report === "number" ? 0 : report[1];
    this.qualityRebuilds = typeof report === "number" ? 0 : report[4] ?? 0;
    this.sampled = typeof report === "number" ? 0 : report[5] ?? 0;
    this.topRefit = typeof report !== "number" && report[3];
    if (typeof report !== "number") this.live = report[2];
    for (let i = 0; i < this.count; i += RAY_STRIDE) {
      const slot = this.words[i] & (MAX - 1);
      const base = slot * RAY_STRIDE;
      const layout = this.changed.get(slot);
      if (layout) this.layouts.set(slot, layout);
      else if (this.layouts.size) this.layouts.delete(slot);
      for (let j = 0; j < RAY_STRIDE; j++) this.previous[base + j] = this.words[i + j];
    }
    for (const key of removed) {
      this.free.push(this.slots.get(key)!);
      this.slots.delete(key);
    }
    if (result & RAY_REBOUND) this.version++;
    return this.count ? result & ~RAY_REBOUND : -1;
  }
}
