/// <reference types="@webgpu/types" />
import { Access } from "./hybrid-graph.ts";

// A compute shader with the resources it binds, each of them said once. The declarations in the shader, their numbers
// and the layout follow from this list, so nothing else has to agree with them.
export interface Binding {
  /** The address space, for buffers. */
  space?: string;
  type: string;
  access: Access;
  layout: Omit<GPUBindGroupLayoutEntry, "binding" | "visibility">;
  view?: GPUTextureViewDescriptor;
}

export const depthTexture: Binding = {
  type: "texture_depth_2d", access: Access.read, layout: { texture: { sampleType: "depth" } }, view: { aspect: "depth-only" },
};
/** Only a part of the texture may be written. */
export const storageTexture = (format: GPUTextureFormat): Binding => ({
  type: `texture_storage_2d<${format}, write>`, access: Access.write, layout: { storageTexture: { format } },
});
export const uniformBuffer = (type: string): Binding => ({
  space: "uniform", type, access: Access.read, layout: { buffer: { type: "uniform" } },
});
export const storageBuffer = (type: string): Binding => ({
  space: "storage, read_write", type, access: Access.readWrite, layout: { buffer: { type: "storage" } },
});

export class Kernel<Name extends string = string> {
  readonly label: string;
  readonly bindings: Readonly<Record<Name, Binding>>;
  readonly names: readonly Name[];
  readonly code: string;
  private readonly built = new WeakMap<GPUDevice, { layout: GPUBindGroupLayout; pipeline: GPUComputePipeline }>();

  /** The shader has a single entry point and declares none of its bindings. */
  constructor(label: string, bindings: Record<Name, Binding>, code: string) {
    this.label = label;
    this.bindings = bindings;
    this.names = Object.keys(bindings) as Name[];
    this.code = this.names.map((name, i) => {
      const { space, type } = bindings[name];
      return `@group(0) @binding(${i}) var${space ? `<${space}>` : ""} ${name}: ${type};\n`;
    }).join("") + code;
  }

  pipeline(device: GPUDevice) {
    return this.build(device).pipeline;
  }

  /** The resources in the order of the names. */
  group(device: GPUDevice, resources: readonly (GPUTexture | GPUBuffer)[]) {
    return device.createBindGroup({ label: this.label, layout: this.build(device).layout, entries: this.names.map((name, binding) => {
      const { layout, view } = this.bindings[name], resource = resources[binding];
      return { binding, resource: layout.buffer ? { buffer: resource as GPUBuffer } : (resource as GPUTexture).createView(view) };
    }) });
  }

  private build(device: GPUDevice) {
    let built = this.built.get(device);
    if (!built) {
      const { label } = this;
      // Said in full, because an automatic layout leaves out what the shader happens not to use.
      const layout = device.createBindGroupLayout({ label, entries: this.names.map((name, binding) =>
        ({ binding, visibility: GPUShaderStage.COMPUTE, ...this.bindings[name].layout })) });
      const pipeline = device.createComputePipeline({
        label, layout: device.createPipelineLayout({ label, bindGroupLayouts: [layout] }),
        compute: { module: device.createShaderModule({ label, code: this.code }) },
      });
      this.built.set(device, built = { layout, pipeline });
    }
    return built;
  }
}
