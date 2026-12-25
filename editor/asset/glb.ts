// Reads and writes GLB files for the asset editor, in Node and in the game.
//
// The glTF JSON is edited in place and new data is appended to the binary chunk, so whatever an edit does not
// mention (extras, unknown extensions, names, skins, animations, extra chunks) comes out as it went in.
// Format: Khronos glTF 2.0 specification, sections 3.6 (accessors) and 4.4 (GLB).

export interface Gltf {
  asset: { version: string; generator?: string };
  scene?: number;
  scenes?: { nodes?: number[]; name?: string }[];
  nodes?: GltfNode[];
  meshes?: { name?: string; primitives: GltfPrimitive[]; weights?: number[]; extras?: unknown; extensions?: Record<string, unknown> }[];
  materials?: GltfMaterial[];
  accessors?: GltfAccessor[];
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
  buffers?: { byteLength: number; uri?: string }[];
  skins?: { joints: number[]; inverseBindMatrices?: number; skeleton?: number }[];
  animations?: { name?: string; samplers: { input: number }[] }[];
  images?: { mimeType?: string; uri?: string; bufferView?: number; name?: string }[];
  textures?: { source?: number; sampler?: number; extensions?: Record<string, { source?: number }> }[];
  samplers?: Record<string, number>[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  [key: string]: unknown;
}
export interface GltfNode {
  name?: string; mesh?: number; skin?: number; children?: number[];
  matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[];
}
export interface GltfPrimitive {
  attributes: Record<string, number>; indices?: number; material?: number; mode?: number;
  targets?: Record<string, number>[]; extensions?: Record<string, unknown>;
}
export interface GltfMaterial {
  name?: string;
  pbrMetallicRoughness?: {
    baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number;
    baseColorTexture?: TextureInfo; metallicRoughnessTexture?: TextureInfo;
  };
  emissiveFactor?: number[];
  normalTexture?: TextureInfo; occlusionTexture?: TextureInfo; emissiveTexture?: TextureInfo;
  alphaMode?: "OPAQUE" | "MASK" | "BLEND"; alphaCutoff?: number; doubleSided?: boolean;
  extensions?: Record<string, any>;
  [key: string]: unknown;
}
export interface TextureInfo { index: number; texCoord?: number; scale?: number; strength?: number; extensions?: { KHR_texture_transform?: TextureShift } & Record<string, unknown> }
export interface TextureShift { offset?: number[]; rotation?: number; scale?: number[]; texCoord?: number }
export interface GltfAccessor {
  bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string;
  normalized?: boolean; min?: number[]; max?: number[]; sparse?: { count: number; indices: { bufferView: number; byteOffset?: number; componentType: number }; values: { bufferView: number; byteOffset?: number } };
}

export interface Glb { json: Gltf; bin: Uint8Array; extra: { type: number; data: Uint8Array }[] }

const MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const align4 = (n: number) => (n + 3) & ~3;

export function readGLB(bytes: Uint8Array): Glb {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || view.getUint32(0, true) !== MAGIC) throw new Error("This is not a GLB file");
  if (view.getUint32(4, true) !== 2) throw new Error("Only glTF 2.0 GLB files can be edited");
  let json: Gltf | undefined, bin: Uint8Array = new Uint8Array(0), seenBin = false;
  const extra: Glb["extra"] = [];
  const end = Math.min(view.getUint32(8, true), bytes.length);
  for (let at = 12; at + 8 <= end;) {
    const size = view.getUint32(at, true), type = view.getUint32(at + 4, true);
    if (at + 8 + size > end) throw new Error("The GLB file is cut short");
    const data = bytes.subarray(at + 8, at + 8 + size);
    if (type === JSON_CHUNK && !json) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === BIN_CHUNK && !seenBin) { bin = data; seenBin = true; }
    else extra.push({ type, data });
    at += 8 + align4(size);
  }
  if (!json) throw new Error("The GLB file has no JSON chunk");
  return { json, bin, extra };
}

export function writeGLB({ json, bin, extra }: Glb): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const chunks = [{ type: JSON_CHUNK, data: text, pad: 0x20 }];
  if (bin.length) chunks.push({ type: BIN_CHUNK, data: bin as Uint8Array<ArrayBuffer>, pad: 0 });
  for (const c of extra) chunks.push({ type: c.type, data: c.data as Uint8Array<ArrayBuffer>, pad: 0 });
  const total = 12 + chunks.reduce((n, c) => n + 8 + align4(c.data.length), 0);
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true); view.setUint32(4, 2, true); view.setUint32(8, total, true);
  let at = 12;
  for (const { type, data, pad } of chunks) {
    const size = align4(data.length);
    view.setUint32(at, size, true); view.setUint32(at + 4, type, true);
    out.set(data, at + 8);
    out.fill(pad, at + 8 + data.length, at + 8 + size);
    at += 8 + size;
  }
  return out;
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const TYPES = {
  5120: [Int8Array, 127], 5121: [Uint8Array, 255], 5122: [Int16Array, 32767], 5123: [Uint16Array, 65535],
  5125: [Uint32Array, 4294967295], 5126: [Float32Array, 1],
} as const;
export type Numbers = Int8Array | Uint8Array | Int16Array | Uint16Array | Uint32Array | Float32Array;

/** The accessor's values as stored: tightly packed, not converted. */
export function readAccessor(glb: Glb, index: number): { array: Numbers; size: number; count: number; normalized: boolean } {
  const a = glb.json.accessors?.[index];
  if (!a) throw new Error(`The file names an accessor ${index} that does not exist`);
  const [Type] = TYPES[a.componentType as keyof typeof TYPES];
  const size = COMPONENTS[a.type], width = size * Type.BYTES_PER_ELEMENT;
  const out = new Type(a.count * size);
  const fill = (into: Numbers, bufferView: number, offset = 0, width: number, count: number) => {
    const v = glb.json.bufferViews![bufferView];
    if (glb.json.buffers?.[v.buffer]?.uri !== undefined) throw new Error("Only GLB files with their data inside can be edited");
    const start = (v.byteOffset ?? 0) + offset, stride = v.byteStride ?? width;
    if (start + (count - 1) * stride + width > glb.bin.length) throw new Error("The GLB file is cut short");
    const bytes = new Uint8Array(into.buffer);
    if (stride === width) bytes.set(glb.bin.subarray(start, start + count * width));
    else for (let i = 0; i < count; i++) bytes.set(glb.bin.subarray(start + i * stride, start + i * stride + width), i * width);
  };
  if (a.bufferView !== undefined) fill(out, a.bufferView, a.byteOffset, width, a.count);
  if (a.sparse) {
    // Only some elements are stored, over the values above or over zeros.
    const { count, indices, values } = a.sparse, [Index] = TYPES[indices.componentType as keyof typeof TYPES];
    const which = new Index(count), what = new Type(count * size);
    fill(which, indices.bufferView, indices.byteOffset, Index.BYTES_PER_ELEMENT, count);
    fill(what, values.bufferView, values.byteOffset, width, count);
    for (let i = 0; i < count; i++) out.set(what.subarray(i * size, (i + 1) * size), which[i] * size);
  }
  return { array: out, size, count: a.count, normalized: !!a.normalized };
}

/** The accessor's values as floating-point numbers, with normalized integers expanded. */
export function readFloats(glb: Glb, index: number): { array: Float32Array; size: number } {
  const { array, size, normalized } = readAccessor(glb, index);
  if (array instanceof Float32Array) return { array, size };
  const out = new Float32Array(array.length);
  const max = normalized ? TYPES[glb.json.accessors![index].componentType as keyof typeof TYPES][1] : 1;
  for (let i = 0; i < array.length; i++) out[i] = Math.max(array[i] / max, normalized ? -1 : -Infinity);
  return { array: out, size };
}

/** Collects new accessors and appends them to the file's binary chunk in one go. */
export class GlbWriter {
  readonly json: Gltf;
  private readonly glb: Glb;
  private parts: Uint8Array[] = [];
  private size: number;

  constructor(glb: Glb) {
    this.json = JSON.parse(JSON.stringify(glb.json));
    this.glb = glb;
    this.size = align4(glb.bin.length);
  }

  private view(bytes: Uint8Array, target?: number): number {
    const view = { buffer: 0, byteOffset: this.size, byteLength: bytes.length, ...(target ? { target } : {}) };
    this.parts.push(bytes);
    this.size += align4(bytes.length);
    return (this.json.bufferViews ??= []).push(view) - 1;
  }

  addPicture(bytes: Uint8Array, mimeType: string): number { return (this.json.images ??= []).push({ mimeType, bufferView: this.view(bytes) }) - 1; }

  add(array: Numbers, type: string, opts: { target?: number; normalized?: boolean; bounds?: boolean } = {}): number {
    const { json } = this;
    const size = COMPONENTS[type];
    const componentType = Number(Object.entries(TYPES).find(([, [T]]) => array instanceof T)![0]);
    const accessor: GltfAccessor = { bufferView: this.view(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), opts.target), componentType, count: array.length / size, type };
    if (opts.normalized) accessor.normalized = true;
    if (opts.bounds) {
      accessor.min = Array(size).fill(Infinity); accessor.max = Array(size).fill(-Infinity);
      for (let i = 0; i < array.length; i++) {
        accessor.min[i % size] = Math.min(accessor.min[i % size], array[i]);
        accessor.max[i % size] = Math.max(accessor.max[i % size], array[i]);
      }
    }
    return (json.accessors ??= []).push(accessor) - 1;
  }

  finish(): Uint8Array {
    if (!this.parts.length) return writeGLB({ ...this.glb, json: this.json });
    const bin = new Uint8Array(this.size);
    bin.set(this.glb.bin);
    let at = align4(this.glb.bin.length);
    for (const p of this.parts) { bin.set(p, at); at += align4(p.length); }
    const buffer = (this.json.buffers ??= [{ byteLength: 0 }])[0];
    buffer.byteLength = this.size;
    return writeGLB({ ...this.glb, json: this.json, bin });
  }
}
