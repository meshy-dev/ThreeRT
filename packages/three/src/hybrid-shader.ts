/// <reference types="@webgpu/types" />
import { Access } from "./hybrid-graph.ts";

// A shader declares each of its resources by name, `@group(0) var depth: texture_depth_2d;`, and code binds them by that
// name. The numbers, the resources of each entry point, their layouts and what a pass reads and writes all follow from
// the text of the shader, so nothing else has to agree with it.

export interface Binding {
  readonly name: string;
  readonly number: number;
  readonly access: Access;
  readonly layout: Omit<GPUBindGroupLayoutEntry, "binding" | "visibility"> & { accelerationStructure?: object };
  readonly view?: GPUTextureViewDescriptor;
}
/** Textures and buffers bind as a whole. */
export type Bindable = GPUTexture | GPUBuffer | GPUTextureView | GPUSampler | GPUBindingResource;

const declaration = /@group\(0\)\s+var(?:<([^>]*)>)?\s+(\w+)\s*:\s*([^;]+);/g;
const dimensions: Record<string, GPUTextureViewDimension | undefined> = {
  "2d": undefined, "2d_array": "2d-array", "3d": "3d", cube: "cube", cube_array: "cube-array",
};

function describe(space: string, type: string): Omit<Binding, "name" | "number"> {
  const { read, write, readWrite } = Access;
  if (space === "uniform") return { access: read, layout: { buffer: { type: "uniform" } } };
  if (space) return space.includes("read_write") ? { access: readWrite, layout: { buffer: { type: "storage" } } }
    : { access: read, layout: { buffer: { type: "read-only-storage" } } };
  if (type === "acceleration_structure") return { access: read, layout: { accelerationStructure: {} } };
  if (type === "sampler") return { access: read, layout: { sampler: {} } };
  if (type === "texture_depth_2d") return { access: read, layout: { texture: { sampleType: "depth" } }, view: { aspect: "depth-only" } };
  const [, storage, shape, format] = /^texture_(storage_)?(\w+?)<\s*(\w+)/.exec(type) ?? [];
  if (!shape || !(shape in dimensions)) throw new Error(`"${type}" is not a type of a resource here`);
  const viewDimension = dimensions[shape], dimension = viewDimension && { viewDimension };
  return storage ? { access: write, layout: { storageTexture: { format: format as GPUTextureFormat, ...dimension } }, view: dimension && { dimension: viewDimension } }
    : { access: read, layout: { texture: { sampleType: format === "u32" ? "uint" : "float", ...dimension } }, view: dimension && { dimension: viewDimension } };
}

interface Reach { calls: Set<string>; resources: Set<string>; filtered: Set<string> }

// Which functions and resources a function names. Its parameters and variables can hide them.
function reach(text: string, functions: ReadonlyMap<string, unknown>, resources: ReadonlyMap<string, unknown>): Reach {
  const found: Reach = { calls: new Set(), resources: new Set(), filtered: new Set() };
  const body = text.indexOf("{"), scopes = [new Set([...text.slice(0, body).matchAll(/(\w+)\s*:/g)].map(match => match[1]))];
  const declared: string[] = [];
  let last = "";
  for (const [token, name] of text.slice(body).matchAll(/[{};]|\b(?:let|const|var)\b(?:\s*<[^>]*>)?\s+(\w+)|\.?\b[A-Za-z_]\w*/g)) {
    if (token === "{") scopes.push(new Set());
    else if (token === "}") scopes.pop();
    // What a variable starts with is still outside of its own scope.
    else if (token === ";") for (const own of declared.splice(0)) scopes.at(-1)!.add(own);
    else if (name) declared.push(name);
    else if (!token.startsWith(".")) {
      if (!scopes.some(scope => scope.has(token))) {
        if (functions.has(token)) found.calls.add(token);
        if (resources.has(token)) {
          found.resources.add(token);
          if (!/^texture(Load|Dimensions|NumLevels|NumLayers)$/.test(last)) found.filtered.add(token);
        }
      }
      last = token;
    }
  }
  return found;
}

export class Shader {
  readonly label: string;
  /** With a number for every resource. */
  readonly code: string;
  private readonly bindings = new Map<string, Binding>();
  private readonly functions = new Map<string, string>();
  private readonly reached = new Map<string, Reach>();
  private readonly kernels = new Map<string, Kernel>();
  private readonly modules = new WeakMap<GPUDevice, GPUShaderModule>();

  constructor(label: string, source: string) {
    this.label = label;
    this.code = source.replace(declaration, (_, space: string | undefined, name: string, type: string) => {
      if (this.bindings.has(name)) throw new Error(`"${label}" declares "${name}" twice`);
      const number = this.bindings.size;
      this.bindings.set(name, { name, number, ...describe(space ?? "", type.trim()) });
      return `@group(0) @binding(${number}) var${space ? `<${space}>` : ""} ${name}: ${type};`;
    });
    const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
    for (const match of text.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
      let at = text.indexOf("{", match.index), depth = 0;
      const brace = /[{}]/g;
      brace.lastIndex = at;
      for (let next = brace.exec(text); next; next = brace.exec(text)) {
        depth += next[0] === "{" ? 1 : -1;
        at = next.index;
        if (!depth) break;
      }
      this.functions.set(match[1], text.slice(match.index, at + 1));
    }
  }

  module(device: GPUDevice) {
    let module = this.modules.get(device);
    if (!module) this.modules.set(device, module = device.createShaderModule(this));
    return module;
  }

  /** A module that was made elsewhere from this label and code. */
  useModule(device: GPUDevice, module: GPUShaderModule) {
    this.modules.set(device, module);
  }

  kernel(entryPoint: string, label = this.label) {
    let kernel = this.kernels.get(entryPoint);
    if (!kernel) this.kernels.set(entryPoint, kernel = new Kernel(this, entryPoint, label, this.resources(entryPoint)));
    return kernel;
  }

  private resources(entryPoint: string) {
    if (!this.functions.has(entryPoint)) throw new Error(`"${this.label}" has no entry point "${entryPoint}"`);
    const seen = new Set([entryPoint]), used = new Set<string>(), filtered = new Set<string>();
    for (const name of seen) {
      let found = this.reached.get(name);
      if (!found) this.reached.set(name, found = reach(this.functions.get(name)!, this.functions, this.bindings));
      for (const call of found.calls) seen.add(call);
      for (const resource of found.resources) used.add(resource);
      for (const resource of found.filtered) filtered.add(resource);
    }
    return [...this.bindings.values()].filter(({ name }) => used.has(name)).map(binding => {
      const { texture } = binding.layout;
      return texture?.sampleType === "float" && !filtered.has(binding.name)
        ? { ...binding, layout: { texture: { ...texture, sampleType: "unfilterable-float" as const } } } : binding;
    });
  }
}

/** An entry point with exactly the resources that it uses. */
export class Kernel {
  readonly label: string;
  readonly bindings: readonly Binding[];
  private readonly shader: Shader;
  private readonly entryPoint: string;
  private readonly layouts = new WeakMap<GPUDevice, GPUBindGroupLayout>();
  private readonly pipelines = new WeakMap<GPUDevice, GPUComputePipeline>();

  /** @internal */
  constructor(shader: Shader, entryPoint: string, label: string, bindings: readonly Binding[]) {
    this.shader = shader;
    this.entryPoint = entryPoint;
    this.label = label;
    this.bindings = bindings;
  }

  pipeline(device: GPUDevice) {
    let pipeline = this.pipelines.get(device);
    if (!pipeline) this.pipelines.set(device, pipeline = device.createComputePipeline(this.descriptor(device)));
    return pipeline;
  }

  async compileAsync(device: GPUDevice) {
    if (this.pipelines.has(device)) return;
    const pipeline = await (device.createComputePipelineAsync?.(this.descriptor(device)) ?? this.pipeline(device));
    if (!this.pipelines.has(device)) this.pipelines.set(device, pipeline);
  }

  /** The resources in the order of the bindings. */
  group(device: GPUDevice, resources: readonly Bindable[]) {
    return device.createBindGroup({ label: this.label, layout: this.layout(device), entries: this.bindings.map(({ number, layout, view }, i) => {
      const resource = resources[i] as GPUTexture;
      return { binding: number, resource: layout.buffer && !("buffer" in resource) ? { buffer: resource as unknown as GPUBuffer }
        : (layout.texture || layout.storageTexture) && typeof resource.createView === "function" ? resource.createView(view) : resource as unknown as GPUBindingResource };
    }) });
  }

  // Said in full, because all resources that a pass declares are bound, whatever the compiler of the shader leaves out.
  private layout(device: GPUDevice) {
    let layout = this.layouts.get(device);
    if (!layout) this.layouts.set(device, layout = device.createBindGroupLayout({ label: this.label, entries: this.bindings.map(({ number, layout }) =>
      ({ binding: number, visibility: GPUShaderStage.COMPUTE, ...layout })) }));
    return layout;
  }

  private descriptor(device: GPUDevice): GPUComputePipelineDescriptor {
    const { label, entryPoint, shader } = this;
    return { label, layout: device.createPipelineLayout({ label, bindGroupLayouts: [this.layout(device)] }),
      compute: { module: shader.module(device), entryPoint } };
  }
}
