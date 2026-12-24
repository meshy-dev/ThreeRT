/// <reference types="@webgpu/types" />
import type { Kernel } from "./hybrid-kernel.ts";

// The passes of a frame. They are recorded again for every frame, each with the resources it reads and writes, and run
// in that order. A pass whose results nobody needs is left out, and a texture that only this graph uses exists from its
// first pass to its last one. What outlives the graph, such as a history, belongs to its owner and is imported.

/** A plain write keeps the rest of the resource. Add `discard` if the pass replaces all of it. */
export const Access = { read: 1, write: 2, readWrite: 3, discard: 4, writeAll: 6 } as const;
export type Access = typeof Access[keyof typeof Access];

export interface TextureDescriptor {
  name: string;
  width: number;
  height: number;
  layers?: number;
  format: GPUTextureFormat;
}
type Resource = GPUTexture | GPUBuffer;

/** A resource in one recording. Import or create it again in the next. */
export class Handle<R extends Resource = Resource> {
  readonly name: string;
  readonly imported: boolean;
  /** For a texture of the graph, only while its passes run. */
  resource?: R;
  /** @internal */ readonly recording: number;
  /** @internal */ readonly descriptor?: TextureDescriptor;
  /** @internal Each write makes a version. This many there are. */
  versions = 0;
  /** @internal The versions that a remaining pass reads. */
  readonly needed: boolean[] = [];
  /** @internal */ usage = 0;
  /** @internal */ first?: Pass;
  /** @internal */ last?: Pass;

  /** @internal */
  constructor(name: string, recording: number, resource?: R, descriptor?: TextureDescriptor) {
    this.name = name;
    this.recording = recording;
    this.resource = resource;
    this.imported = !!resource;
    this.descriptor = descriptor;
  }
}

type Commands = { compute: GPUComputePassEncoder } | { encoder: GPUCommandEncoder };
interface Use {
  handle: Handle;
  access: Access;
  /** The version it finds. A write makes the next one. */
  version: number;
  usage: number;
}
interface Pass {
  name: string;
  compute: boolean;
  culling: boolean;
  uses: Use[];
  run?: (commands: never) => void;
  kept: boolean;
}

/** Declares what a pass uses. Everything its function touches has to be here. */
export class PassBuilder<C extends Commands> {
  private readonly pass: Pass;
  private readonly recording: number;

  /** @internal */
  constructor(pass: Pass, recording: number) {
    this.pass = pass;
    this.recording = recording;
  }

  useTexture(handle: Handle<GPUTexture>, access: Access = Access.read) {
    this.use(handle, access, (access & Access.read ? GPUTextureUsage.TEXTURE_BINDING : 0) |
      (access & Access.write ? GPUTextureUsage.STORAGE_BINDING : 0));
    return this;
  }

  useBuffer(handle: Handle<GPUBuffer>, access: Access = Access.read) {
    this.use(handle, access, 0);
    return this;
  }

  /** For a pass with an effect that the graph cannot see. */
  allowPassCulling(value: boolean) {
    this.pass.culling = value;
    return this;
  }

  setRenderFunc(run: (commands: C) => void) {
    this.pass.run = run;
    return this;
  }

  private use(handle: Handle, access: Access, usage: number) {
    const { pass } = this;
    const fail = (reason: string) => new Error(`Pass "${pass.name}" ${reason} "${handle.name}"`);
    if (handle.recording !== this.recording) throw fail("uses a resource of an earlier recording,");
    const version = handle.versions;
    if (access & Access.read && !version && !handle.imported) throw fail("reads what no pass has written,");
    if (access & Access.write) {
      for (const use of pass.uses) if (use.handle === handle && use.access & Access.write) throw fail("writes twice to");
      handle.versions++;
    }
    pass.uses.push({ handle, access, version, usage });
  }
}

// Textures and groups are released after this many frames without a use.
const staleFrames = 10;

interface Pooled { texture: GPUTexture; order: number; used: number }
interface Bound { resources: Resource[]; group: GPUBindGroup; used: number }

export class RenderGraph {
  private readonly device: GPUDevice;
  private passes: Pass[] = [];
  private recording = 0;
  private frame = 0;
  private running = false;
  private readonly pool = new Map<string, Pooled[]>();
  private readonly taken = new Map<Handle, { key: string; entry: Pooled }>();
  private created = 0;
  private readonly groups = new Map<Kernel, Bound[]>();

  constructor(device: GPUDevice) {
    this.device = device;
  }

  /** A frame can have several recordings. */
  beginRecording(frame: number) {
    if (this.running) throw new Error("A recording cannot begin while the graph runs");
    this.passes = [];
    this.recording++;
    this.frame = frame;
  }

  import<R extends Resource>(name: string, resource: R) {
    return new Handle(name, this.recording, resource);
  }

  /** A texture for this recording alone. It starts with whatever was in its memory. */
  createTexture(descriptor: TextureDescriptor) {
    return new Handle<GPUTexture>(descriptor.name, this.recording, undefined, descriptor);
  }

  addComputePass(name: string) {
    return this.add<{ compute: GPUComputePassEncoder }>(name, true);
  }

  /** For copies, clears and code with passes of its own. */
  addUnsafePass(name: string) {
    return this.add<{ encoder: GPUCommandEncoder }>(name, false);
  }

  /** One dispatch of a kernel, whose bindings say what it reads and writes. */
  addDispatch<Name extends string>(kernel: Kernel<Name>, resources: Record<Name, Handle>, x: number, y = 1, z = 1) {
    const builder = this.addComputePass(kernel.label);
    for (const name of kernel.names) {
      const { access, layout } = kernel.bindings[name];
      if (layout.buffer) builder.useBuffer(resources[name] as Handle<GPUBuffer>, access);
      else builder.useTexture(resources[name] as Handle<GPUTexture>, access);
    }
    return builder.setRenderFunc(({ compute }) => {
      compute.setPipeline(kernel.pipeline(this.device));
      compute.setBindGroup(0, this.group(kernel, resources));
      compute.dispatchWorkgroups(x, y, z);
    });
  }

  endRecordingAndExecute(encoder: GPUCommandEncoder) {
    this.running = true;
    try {
      this.compile();
      for (const pass of this.passes) if (pass.kept) this.execute(pass, encoder);
    } finally {
      // Only after an error is something left here.
      for (const handle of this.taken.keys()) this.release(handle);
      this.running = false;
      this.passes = [];
      this.purge();
    }
  }

  dispose() {
    for (const entries of this.pool.values()) for (const { texture } of entries) texture.destroy();
    this.pool.clear();
    this.groups.clear();
  }

  private add<C extends Commands>(name: string, compute: boolean) {
    if (this.running) throw new Error(`Pass "${name}" was added while the graph runs`);
    const pass: Pass = { name, compute, culling: true, uses: [], kept: false };
    this.passes.push(pass);
    return new PassBuilder<C>(pass, this.recording);
  }

  // A write comes before its reads, so one walk from the end finds every pass that something visible depends on.
  private compile() {
    for (let i = this.passes.length - 1; i >= 0; i--) {
      const pass = this.passes[i];
      if (!pass.run) throw new Error(`Pass "${pass.name}" has no function`);
      pass.kept = !pass.culling;
      for (const { handle, access, version } of pass.uses)
        if (access & Access.write && (handle.imported || handle.needed[version + 1])) pass.kept = true;
      if (!pass.kept) continue;
      for (const { handle, access, version, usage } of pass.uses) {
        // A write that keeps the rest of the resource needs the version before it only if its own is needed.
        if (access & Access.read || (!(access & Access.discard) && handle.needed[version + 1])) handle.needed[version] = true;
        handle.usage |= usage;
        handle.first = pass;
        handle.last ??= pass;
      }
    }
  }

  private execute(pass: Pass, encoder: GPUCommandEncoder) {
    for (const { handle } of pass.uses) if (handle.first === pass && !handle.resource) this.acquire(handle);
    if (pass.compute) {
      const compute = encoder.beginComputePass({ label: pass.name });
      pass.run!({ compute } as never);
      compute.end();
    } else pass.run!({ encoder } as never);
    for (const { handle } of pass.uses) if (handle.last === pass && this.taken.has(handle)) this.release(handle);
  }

  private acquire(handle: Handle) {
    const { width, height, layers = 1, format } = handle.descriptor!, { usage } = handle;
    const key = `${width},${height},${layers},${format},${usage}`;
    let free = this.pool.get(key);
    if (!free) this.pool.set(key, free = []);
    // Always the newest one, so that a frame like the last gets the same textures and keeps its groups.
    let entry = free.reduce<Pooled | undefined>((best, next) => !best || next.order > best.order ? next : best, undefined);
    if (entry) free.splice(free.indexOf(entry), 1);
    else entry = { order: this.created++, used: 0,
      texture: this.device.createTexture({ label: handle.name, size: [width, height, layers], format, usage }) };
    entry.used = this.frame;
    handle.resource = entry.texture;
    this.taken.set(handle, { key, entry });
  }

  private release(handle: Handle) {
    const { key, entry } = this.taken.get(handle)!;
    this.pool.get(key)!.push(entry);
    this.taken.delete(handle);
    handle.resource = undefined;
  }

  private group<Name extends string>(kernel: Kernel<Name>, handles: Record<Name, Handle>) {
    let bound = this.groups.get(kernel as unknown as Kernel);
    if (!bound) this.groups.set(kernel as unknown as Kernel, bound = []);
    const { names } = kernel;
    search: for (const entry of bound) {
      for (let i = 0; i < names.length; i++) if (entry.resources[i] !== handles[names[i]].resource) continue search;
      entry.used = this.frame;
      return entry.group;
    }
    const resources = names.map(name => handles[name].resource!), group = kernel.group(this.device, resources);
    bound.push({ resources, group, used: this.frame });
    return group;
  }

  private purge() {
    const stale = ({ used }: { used: number }) => used + staleFrames < this.frame;
    for (const [key, entries] of this.pool) {
      if (!entries.some(stale)) continue;
      for (const entry of entries) if (stale(entry)) entry.texture.destroy();
      this.pool.set(key, entries.filter(entry => !stale(entry)));
    }
    for (const [kernel, bound] of this.groups) if (bound.some(stale)) this.groups.set(kernel, bound.filter(entry => !stale(entry)));
  }
}
