/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { diffuseColor, metalness, mrt, normalWorld, output, positionWorld, roughness, vec3, vec4 } from "three/tsl";
import { nativeBackend } from "../three-compat.ts";
import { CELL, channels, packShader, type Layout } from "./layout.ts";

/** Gives a material its four numbers (the layout's `guide`), each from -1 to 1. */
export function neuralGuide(material: THREE.NodeMaterial, guide: THREE.Node) {
  (material as any).mrtNode = mrt({ guide: vec4(guide as any).mul(0.5).add(0.5) } as any);
}

/** Draws a view once into all that a network wants to know of it, and packs that for it. */
export class NeuralInputs {
  readonly target: THREE.RenderTarget;
  private readonly outputs: ReturnType<typeof mrt>;
  private readonly frame: GPUBuffer;
  private readonly values = new Float32Array(20);
  private bindings?: GPUBindGroupLayout;
  private pipeline?: GPUComputePipeline;
  private readonly groups = new WeakMap<GPUBuffer, { textures: GPUTexture[]; group: GPUBindGroup }>();
  readonly channels: number;
  readonly renderer: THREE.WebGPURenderer;
  readonly layout: Layout;
  readonly width: number;
  readonly height: number;
  constructor(renderer: THREE.WebGPURenderer, layout: Layout, width: number, height: number, samples = 4) {
    this.renderer = renderer; this.layout = layout; this.width = width; this.height = height;
    this.channels = channels(layout);
    const half = THREE.HalfFloatType, byte = THREE.UnsignedByteType;
    this.target = new THREE.RenderTarget(width, height, { count: 5, type: half, samples, depthBuffer: true });
    for (const [i, [name, type]] of ([["output", half], ["albedo", byte], ["normal", half], ["position", half], ["guide", byte]] as const).entries()) {
      const t = this.target.textures[i]!;
      t.name = name; t.type = type; t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false;
    }
    // As the network was taught: on traced light, or on what three.js draws by itself.
    this.target.texture.userData.threeRTMainView = layout.traced === true;
    const [x, y, z] = layout.origin;
    this.outputs = mrt({
      output, albedo: vec4((diffuseColor as any).rgb, metalness), normal: vec4(normalWorld as any, roughness),
      position: vec4((positionWorld as any).sub(vec3(x, y, z)), 1), guide: vec4(0.5),
    } as any);
    this.frame = this.device.createBuffer({ label: "ThreeRT neural view", size: 80, usage: 0x40 | 0x08 });
  }
  private get device(): GPUDevice { return nativeBackend(this.renderer).device!; }
  texture(i: number): GPUTexture { return (nativeBackend(this.renderer) as any).get(this.target.textures[i]!).texture; }

  draw(scene: THREE.Object3D, camera: THREE.Camera) {
    const r = this.renderer, before = { target: r.getRenderTarget(), mrt: r.getMRT() };
    r.setRenderTarget(this.target);
    r.setMRT(this.outputs as any);
    try { r.render(scene as THREE.Scene, camera); } finally { r.setRenderTarget(before.target); r.setMRT(before.mrt); }
  }

  /** `tensor`: rows of `stride` bytes, a channel after the other. In a submission of its own, which a network can wait for. */
  pack(tensor: GPUBuffer, stride: number, camera: THREE.Camera, conditions: ArrayLike<number> = []) {
    const d = this.device, w = this.width / CELL, h = this.height / CELL;
    // Said in full: a network that does without one of the textures would have it left out of an automatic layout.
    this.bindings ??= d.createBindGroupLayout({ entries: [
      ...this.target.textures.map((_, binding) => ({ binding, visibility: 4, texture: { sampleType: "unfilterable-float" as const } })),
      { binding: 5, visibility: 4, buffer: { type: "uniform" } }, { binding: 6, visibility: 4, buffer: { type: "storage" } },
    ] });
    this.pipeline ??= d.createComputePipeline({ label: "ThreeRT neural input", layout: d.createPipelineLayout({ bindGroupLayouts: [this.bindings] }), compute: { module: d.createShaderModule({ code: packShader(this.layout, w, h, stride) }) } });
    camera.getWorldPosition(eye);
    this.values.fill(0);
    this.values.set([eye.x - this.layout.origin[0], eye.y - this.layout.origin[1], eye.z - this.layout.origin[2]]);
    for (let i = 0; i < Math.min(16, conditions.length); i++) this.values[4 + i] = conditions[i]!;
    d.queue.writeBuffer(this.frame, 0, this.values);
    const textures = this.target.textures.map((_, i) => this.texture(i));
    let known = this.groups.get(tensor);
    if (!known || known.textures.some((t, i) => t !== textures[i])) {
      const entries: GPUBindGroupEntry[] = textures.map((t, binding) => ({ binding, resource: t.createView() }));
      entries.push({ binding: 5, resource: { buffer: this.frame } }, { binding: 6, resource: { buffer: tensor } });
      this.groups.set(tensor, known = { textures, group: d.createBindGroup({ layout: this.bindings, entries }) });
    }
    const e = d.createCommandEncoder({ label: "ThreeRT neural input" }), p = e.beginComputePass();
    p.setPipeline(this.pipeline);
    p.setBindGroup(0, known.group);
    p.dispatchWorkgroups(Math.ceil(w / 16), Math.ceil(h / 8));
    p.end();
    d.queue.submit([e.finish()]);
  }
  dispose() { this.target.dispose(); this.frame.destroy(); }
}
const eye = new THREE.Vector3();
