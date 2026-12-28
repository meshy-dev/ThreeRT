import type { BufferGeometry } from "three/webgpu";
import { hitRecords, type HitRecords } from "./records.ts";

// Hit shaders address 16-byte records. A geometry can appear many times and
// in a different order each frame. Keep the live blocks in address order.
// Only the GPU has the records. They are made from the geometry again when it
// changes, and copied from buffer to buffer when they have to go elsewhere.
export type TriangleBlock = {
  geometry: BufferGeometry;
  offset: number;
  length: number;
  frame: number;
  dirty: boolean;
  /** Where the buffer has its records, unless they are dirty. */
  from?: number;
  /** Compute owns this range. Never cover it with a merged host upload. */
  deviceOnly?: boolean;
};

/** At most so many records are encoded for one write, unless a single geometry has more. */
const together = 1 << 16;

export abstract class TriangleTable<T extends TriangleBlock> {
  /** Records on their way to the buffer. */
  private staged = new Uint32Array(0);
  private readonly blocks: T[] = [];
  private end = 0;
  private active = 0;
  private used = 0;
  private added = 0;
  /** Whether records in the buffer have another address by now. */
  private moved = false;
  protected frame = 0;
  buffer?: GPUBuffer;
  /** Bytes that the buffer has from the start. */
  reserve = 0;

  get bytes() { return this.end * 16; }

  begin() {
    this.frame++;
    this.active = this.used = this.added = 0;
  }

  protected claim(cache: WeakMap<BufferGeometry, T>, geometry: BufferGeometry, length: number) {
    let block = cache.get(geometry);
    if (block?.frame === this.frame) return block;
    if (!block || block.frame !== this.frame - 1 || block.length !== length) {
      block = { geometry, length, offset: this.end, dirty: true } as T;
      cache.set(geometry, block);
      this.blocks.push(block);
      this.added++;
      this.end += length;
    }
    block.frame = this.frame;
    this.used++;
    this.active += length;
    return block;
  }

  // Drop invisible geometry without shifting its neighbours. Compact only
  // under memory pressure, before the instance rows read their addresses.
  layout(limit: number) {
    if (this.used !== this.blocks.length) {
      let keep = 0;
      for (const b of this.blocks) if (b.frame === this.frame) this.blocks[keep++] = b;
      this.blocks.length = keep;
      const tail = this.blocks[keep - 1];
      this.end = tail ? tail.offset + tail.length : 0;
    }
    if (this.added && this.end !== this.active) {
      // Place newcomers in the gaps left by departing geometry. One
      // forward scan, with no movement of any surviving record.
      const kept = this.blocks.length - this.added;
      let i = 0, cursor = 0, reorder = false;
      for (let j = kept; j < this.blocks.length; j++) {
        const b = this.blocks[j];
        while (i < kept && cursor + b.length > this.blocks[i].offset) {
          const prev = this.blocks[i++];
          cursor = prev.offset + prev.length;
        }
        if (i < kept) reorder = true;
        b.offset = cursor;
        cursor += b.length;
      }
      const tail = this.blocks[kept - 1];
      this.end = Math.max(cursor, tail ? tail.offset + tail.length : 0);
      if (reorder) this.blocks.sort((a, b) => a.offset - b.offset);
    }
    this.added = 0;
    if (this.end === this.active) return;
    // Bound slack to one third of the table. Don't let holes force a
    // larger buffer or a raster fallback when the active records fit.
    const capacity = this.buffer?.size ?? limit;
    const compact = (this.end > 1.5 * this.active && this.bytes > this.reserve) || this.bytes > limit ||
      (this.bytes > capacity && this.active * 16 <= capacity);
    if (!compact) return;
    this.end = 0;
    for (const b of this.blocks) {
      if (!b.dirty && !b.deviceOnly && b.from !== this.end) this.moved = true;
      b.offset = this.end;
      this.end += b.length;
    }
  }

  /** Its records, from word `at` of `data` on. */
  protected abstract encode(block: T, data: Uint32Array, at: number, records?: HitRecords): void;

  /** Another buffer, with the records that stay. (Nothing can be copied within a buffer.) */
  private renew(device: GPUDevice) {
    const old = this.buffer;
    let size = old?.size ?? 0;
    if (size < this.bytes) {
      // Leave room for new geometry without doubling a large city on
      // the first visibility change. The binding limit is still exact.
      size = Math.min(Math.ceil(Math.max(this.bytes * 1.125, size * 1.5, this.reserve) / 4096) * 4096,
        device.limits.maxStorageBufferBindingSize);
    }
    const buffer = this.buffer = device.createBuffer({
      size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    });
    this.moved = false;
    if (!old) return buffer;
    const encoder = device.createCommandEncoder();
    let first: T | undefined, last: T | undefined;
    const flush = () => {
      if (!first || !last) return;
      encoder.copyBufferToBuffer(old, first.from! * 16, buffer, first.offset * 16, (last.offset + last.length - first.offset) * 16);
    };
    // Those that go equally far are copied together. What lies between them is written later.
    for (const b of this.blocks) {
      if (b.dirty || b.deviceOnly) continue;
      if (first && b.offset - b.from! !== last!.offset - last!.from!) {
        flush();
        first = undefined;
      }
      first ??= b;
      last = b;
    }
    flush();
    for (const b of this.blocks) if (!b.dirty) b.from = b.offset;
    device.queue.submit([encoder.finish()]);
    old.destroy();
    return buffer;
  }

  upload(device: GPUDevice) {
    if (!this.bytes) return 0;
    const buffer = !this.buffer || this.buffer.size < this.bytes || this.moved ? this.renew(device) : this.buffer;
    const { blocks } = this, records = hitRecords(device);
    let bytes = 0, most = 0;
    for (let i = 0; i < blocks.length;) {
      const first = blocks[i];
      if (first.deviceOnly) first.dirty = false;
      if (!first.dirty) {
        i++;
        continue;
      }
      // Neighbours that have changed go in one write, with a short hole between them.
      let next = i + 1, end = first.offset + first.length;
      for (; next < blocks.length; next++) {
        const b = blocks[next];
        if (!b.dirty || b.deviceOnly || b.offset - end >= 256 || b.offset + b.length - first.offset > together) break;
        end = b.offset + b.length;
      }
      const words = (end - first.offset) * 4;
      most = Math.max(most, words);
      if (this.staged.length < words) this.staged = new Uint32Array(words);
      for (let k = i; k < next; k++) this.encode(blocks[k], this.staged, (blocks[k].offset - first.offset) * 4, records);
      device.queue.writeBuffer(buffer, first.offset * 16, this.staged, 0, words);
      bytes += words * 4;
      // A canceled draw leaves the rest for the next one.
      for (; i < next; i++) {
        blocks[i].dirty = false;
        blocks[i].from = blocks[i].offset;
      }
    }
    if (this.staged.length > 4 * most) this.staged = new Uint32Array(most);
    return bytes;
  }

  dispose() {
    this.blocks.length = 0;
    this.buffer?.destroy();
    this.buffer = undefined;
    this.staged = new Uint32Array(0);
    this.moved = false;
    this.end = 0;
    this.frame++;
  }
}
