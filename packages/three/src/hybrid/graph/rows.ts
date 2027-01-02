/// <reference types="@webgpu/types" />

// Keep nearby edits in one write. For ordered rows (especially motion),
// skip untouched gaps of at least 4 KiB rather than uploading the whole table.
const GAP_WORDS = 4096 / Float32Array.BYTES_PER_ELEMENT;

// A canceled frame keeps pending edits until the next upload.
export class Rows {
  readonly stride: number;
  private data: Float32Array<ArrayBuffer>;
  /** What the buffer does not have yet: where each stretch starts and ends, in order and at least `GAP_WORDS` apart. */
  private readonly spans: number[] = [];
  private count = 0;
  buffer?: GPUBuffer;
  /** Bytes after all rows that only the GPU writes. */
  tail = 0;
  private readonly sparse: boolean;
  constructor(stride: number, sparse = false) {
    this.sparse = sparse;
    this.stride = stride;
    this.data = new Float32Array(32 * stride);
  }
  // Keep the allocation and pending edits. The binding limit applies to
  // the slots referenced by this draw, even after a larger view was skipped.
  begin() { this.count = this.tail = 0; }
  // The row is already in the table. Include it in this draw's binding size.
  retain(slot: number) { this.count = Math.max(this.count, (slot + 1) * this.stride); }
  private grow(end: number) {
    if (end > this.data.length) {
      const bigger = new Float32Array(Math.max(this.data.length * 2, end));
      bigger.set(this.data);
      this.data = bigger;
    }
    this.count = Math.max(this.count, end);
  }
  /** The table has at least so many rows, those that nobody has set with zeros. */
  reserve(rows: number) { this.grow(rows * this.stride); }
  /** The GPU has written into these rows, and is to have what was set here again. */
  renew(first: number, end: number) {
    const from = first * this.stride, until = Math.min(end * this.stride, this.data.length);
    if (from < until) this.mark(from, until);
  }
  private mark(from: number, until: number) {
    // Rows are set in the order of the draws, not of the table: an edit can lie before, within or between others.
    const { spans } = this;
    // Behind all stretches that start before it, or where it starts.
    let i = 0, end = spans.length;
    while (i < end) {
      const middle = (i + end >> 2) * 2;
      if (spans[middle] > from) end = middle;
      else i = middle + 2;
    }
    if (i && from - spans[i - 1] < GAP_WORDS) from = spans[i -= 2];
    let next = i;
    for (; next < spans.length && spans[next] - until < GAP_WORDS; next += 2) until = Math.max(until, spans[next + 1]);
    if (next === i + 2) {
      spans[i] = from;
      spans[i + 1] = until;
    } else spans.splice(i, next - i, from, until);
  }
  set(slot: number, row: Float32Array) {
    const start = slot * this.stride;
    const end = start + this.stride;
    this.grow(end);
    for (let j = 0; j < this.stride; j++) {
      if (this.data[start + j] === row[j]) continue;
      // Large property records often change by one uniform. WebGPU permits
      // word-aligned copies, so keep the unchanged prefix and suffix on GPU.
      const from = this.sparse ? start+j : start;
      let until = end;
      if (this.sparse) while (until > from+1 && this.data[until-1] === row[until-start-1]) until--;
      this.data.set(row, start);
      this.mark(from, until);
      break;
    }
  }
  get bytes() { return this.count * 4; }
  /** The rows that fit before the tail, whether in use or not. */
  get capacity() { return this.data.length / this.stride; }
  get extent() { return this.tail ? this.data.byteLength + this.tail : this.bytes; }
  get changed() { return this.spans[0] < this.count; }
  upload(device: GPUDevice) {
    const { spans } = this;
    if (!this.buffer || this.buffer.size < this.extent) {
      this.buffer?.destroy();
      this.buffer = device.createBuffer({
        size: Math.min(this.data.byteLength + this.tail, device.limits.maxStorageBufferBindingSize),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      spans.splice(0, spans.length, 0, Math.max(this.count, spans[spans.length - 1] ?? 0));
    }
    // A view that was skipped may have left rows above the end of the buffer. They wait until it has grown.
    const end = Math.min(this.data.length, this.buffer.size / 4);
    let words = 0, i = 0;
    for (; spans[i] < end; i += 2) {
      const start = spans[i], count = Math.min(spans[i + 1], end) - start;
      if (count) device.queue.writeBuffer(this.buffer, start * 4, this.data, start, count);
      words += count;
    }
    if (spans[i - 1] > end) spans[i -= 2] = end;
    spans.splice(0, i);
    return words * 4;
  }
}
