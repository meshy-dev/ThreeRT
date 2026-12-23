// Which lights reach something in each square of the picture. The light loop (hybrid-light-loop.ts) looks at every light
// of the view for every fragment: with seventeen of them, more than half of its time on an Adreno 740 went to lights
// that are too far away (2.2 of 4.1 ms at 720x405). The depth of the picture is known before the lights are needed, and
// a thousand squares are tested in no time.
import * as T from "three/webgpu";
import { ivec2, screenCoordinate, textureLoad } from "three/tsl";
import { nativeBackend } from "./three-compat.ts";

/** Pixels along the side of a square. */
const TILE = 16;
/** A bit for each light. */
export const TILE_LIGHTS = 32;

const shader = /* wgsl */ `
struct View {
  // x and y of the projection's scale and shift.
  lens: vec4f,
  // Depth's scale and offset, the near plane, lights.
  depth: vec4f,
  // Without a perspective every light stays in every square.
  size: vec2u, everywhere: u32, pad: u32,
  lights: array<vec4f, ${TILE_LIGHTS}>, // position in view space, range
}
@group(0) @binding(0) var depth: texture_depth_2d;
@group(0) @binding(1) var<uniform> view: View;
@group(0) @binding(2) var lists: texture_storage_2d<rg32uint, write>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let first = id.xy * ${TILE}u;
  if (any(first >= view.size)) { return; }
  let end = min(first + ${TILE}u, view.size);
  if (view.everywhere != 0u) {
    let all = select(0xffffffffu, (1u << (u32(view.depth.w) & 31u)) - 1u, view.depth.w < ${TILE_LIGHTS}.0);
    textureStore(lists, id.xy, vec4u(all, all, 0u, 0u));
    return;
  }
  var low = 1.0;
  var high = 0.0;
  var sky = false;
  for (var y = first.y; y < end.y; y++) {
    for (var x = first.x; x < end.x; x++) {
      let d = textureLoad(depth, vec2u(x, y), 0);
      if (d >= 1.0) { sky = true; } else { low = min(low, d); high = max(high, d); }
    }
  }
  // Distances ahead of the camera. Glass can be anywhere in front of the solid surfaces.
  let near = view.depth.y / (low + view.depth.x);
  let far = view.depth.y / (high + view.depth.x);
  let behind = select(far, 1e9, sky);
  let a = vec2f(first) / vec2f(view.size) * 2.0 - 1.0;
  let b = vec2f(end) / vec2f(view.size) * 2.0 - 1.0;
  // The slopes of the square's edges. Rows count downwards.
  let s = (vec4f(a.x, -b.y, b.x, -a.y) + view.lens.zwzw) / view.lens.xyxy;
  var solid = 0u;
  var open = 0u;
  for (var i = 0u; i < u32(view.depth.w); i++) {
    let light = view.lights[i];
    let p = vec3f(light.xy, -light.z);
    let bit = 1u << i;
    if (light.w <= 0.0) { solid |= bit; open |= bit; continue; }
    if (high > 0.0 && reaches(p, light.w, s, near, far)) { solid |= bit; }
    if (reaches(p, light.w, s, view.depth.z, behind)) { open |= bit; }
  }
  textureStore(lists, id.xy, vec4u(solid, open, 0u, 0u));
}
// A sphere and the box around the square's part of space.
fn reaches(p: vec3f, range: f32, s: vec4f, near: f32, far: f32) -> bool {
  let low = vec3f(min(s.xy * near, s.xy * far), near);
  let high = vec3f(max(s.zw * near, s.zw * far), far);
  let d = p - clamp(p, low, high);
  return dot(d, d) < range * range;
}
`;

export class LightTiles {
  /** Red holds the lights that reach the solid surfaces, green those that reach anything in front of them. */
  private readonly lists = new T.StorageTexture(1, 1);
  private readonly data = new Float32Array(12 + 4 * TILE_LIGHTS);
  private readonly words = new Uint32Array(this.data.buffer);
  private columns = 0;
  private lines = 0;
  private pipeline?: GPUComputePipeline;
  private uniform?: GPUBuffer;
  private group?: GPUBindGroup;
  private bound?: { depth: GPUTexture; lists: GPUTexture };

  constructor() {
    this.lists.format = T.RGIntegerFormat;
    this.lists.type = T.UnsignedIntType;
    this.lists.generateMipmaps = false;
    this.lists.magFilter = this.lists.minFilter = T.NearestFilter;
  }

  /** The lights at a pixel, as bits. */
  at(solid: boolean) {
    const lists = textureLoad(this.lists, ivec2(screenCoordinate).div(TILE)) as unknown as T.Node<"uvec4">;
    return solid ? lists.x : lists.y;
  }

  /** `rows` has the lights of the loop, four vectors for each, with position and range in the first. */
  run(renderer: T.WebGPURenderer, device: GPUDevice, camera: T.Camera, depth: GPUTexture, width: number, height: number, rows: readonly T.Vector4[], stride: number, count: number) {
    const { data, words, lists } = this, p = camera.projectionMatrix.elements;
    const columns = Math.ceil(width / TILE), lines = Math.ceil(height / TILE);
    if (this.columns < columns || this.lines < lines) {
      this.columns = Math.max(this.columns, columns);
      this.lines = Math.max(this.lines, lines);
      lists.setSize(this.columns, this.lines, 1);
    }
    data.set([p[0], p[5], p[8], p[9], p[10], p[14], (camera as T.PerspectiveCamera).near, count]);
    words[8] = width;
    words[9] = height;
    words[10] = +!(camera as T.PerspectiveCamera).isPerspectiveCamera;
    for (let i = 0; i < count; i++) rows[i * stride].toArray(data, 12 + 4 * i);
    this.uniform ??= device.createBuffer({ label: "ThreeRT light tiles", size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.uniform, 0, data, 0, 12 + 4 * count);
    renderer.initTexture(lists);
    const { texture } = nativeBackend(renderer).get(lists);
    const pipeline = this.pipeline ??= device.createComputePipeline({
      label: "ThreeRT light tiles", layout: "auto", compute: { module: device.createShaderModule({ label: "ThreeRT light tiles", code: shader }) },
    });
    if (!this.group || this.bound?.depth !== depth || this.bound.lists !== texture) {
      this.bound = { depth, lists: texture };
      this.group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: depth.createView({ aspect: "depth-only" }) },
        { binding: 1, resource: { buffer: this.uniform } },
        { binding: 2, resource: texture.createView() },
      ] });
    }
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.group);
    pass.dispatchWorkgroups(Math.ceil(columns / 8), Math.ceil(lines / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.lists.dispose();
    this.uniform?.destroy();
  }
}
