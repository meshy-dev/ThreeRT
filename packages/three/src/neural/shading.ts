/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { texture } from "three/tsl";
import { nativeBackend } from "../three-compat.ts";
import { NeuralInputs } from "./inputs.ts";
import { CELL, channels, NEURAL_LIMITS, OUTPUTS, parseModel, unpackShader, type ModelFile } from "./layout.ts";
import { ShaderNetwork } from "./shaders.ts";

/** What ThreeRT's `GPUDevice` has beyond the standard (webgpu/js/webgpu.ts). */
interface Slot { index: number; input: GPUBuffer; output: GPUBuffer }
interface Shape { channels: number; width: number; height: number; stride: number }
interface Network {
  slots: readonly Slot[]; input: Shape; output: Shape;
  placement: { cpu: number; gpu: number; neuralEngine: number };
  run(slot: Slot): number;
  state(): { busy: boolean; run: number; ms: number }[];
  destroy(): void;
}
type Units = "neural-engine" | "gpu" | "cpu";
interface NeuralDevice extends GPUDevice { neural?: { load(spec: Uint8Array, weights: Uint8Array, units?: Units): Promise<Network> } }

export interface NeuralShadingOptions {
  /** The view that it shades. Default: the first one that is drawn. Every other (an overlay, a mirror, a second player) is
   *  drawn by three.js as ever. */
  scene?: THREE.Object3D;
  camera?: THREE.Camera;
  /** The network: a file that `tools/neural` made, or its address. */
  model: string | ArrayBuffer | Uint8Array;
  /** The scene's numbers that the network was trained with, in the same order (the layout's `conditions`). */
  conditions?: () => ArrayLike<number>;
  /** What runs it: Core ML on the Neural Engine, which leaves the GPU to the renderer, on the GPU or on the processor; or
   *  compute shaders, on any device with WebGPU. Default: the Neural Engine, and compute shaders where there is none. */
  units?: Units | "shaders";
  /** The most milliseconds that a run may take in compute shaders. They take the renderer's own time, so a device that is
   *  slower goes without the network. Default 40. */
  maxShaderMs?: number;
  /** Samples of a pixel in the picture that the network gets. Default 4. */
  samples?: 1 | 4;
}

export interface NeuralShadingStats {
  /** What runs the network. */
  units?: Units | "shaders";
  /** The network has made the picture that is on the screen. */
  active: boolean;
  /** Why it has not. */
  reason: string;
  /** Milliseconds of the network's last run, and pictures it made. */
  networkMs: number;
  runs: number;
  /** Frames for which no slot was free: the picture before stayed. */
  waited: number;
  /** Shares of the network's estimated cost, by where Core ML plans to run it. */
  placement: { cpu: number; gpu: number; neuralEngine: number };
}

/** Light that a network has learned from path-traced pictures of a scene, on top of what three.js draws. */
export class NeuralShading {
  enabled = true;
  scene?: THREE.Object3D;
  camera?: THREE.Camera;
  readonly stats: NeuralShadingStats = { active: false, reason: "loading", networkMs: 0, runs: 0, waited: 0, placement: { cpu: 0, gpu: 0, neuralEngine: 0 } };
  /** Resolves once the network is there, to whether it is. */
  readonly ready: Promise<boolean>;
  /** The newest picture: linear light. */
  readonly picture: THREE.StorageTexture;
  private network?: Network;
  private file?: ModelFile;
  inputs?: NeuralInputs;
  private unpack?: GPUComputePipeline;
  /** The albedo of each slot's picture, since the next one is drawn before the network is done. */
  private albedo: GPUTexture[] = [];
  private readonly groups = new Map<number, GPUBindGroup>();
  private readonly runs = [0, 0, 0];
  private shown = 0;
  /** Runs up to this one began before it was last switched off. */
  private since = 0;
  /** `renderAsync` waits for its picture, and no other may come between. */
  private still = false;
  private readonly screen: THREE.RenderPipeline;
  private disposed = false;

  readonly renderer: THREE.WebGPURenderer;
  readonly options: NeuralShadingOptions;
  constructor(renderer: THREE.WebGPURenderer, options: NeuralShadingOptions) {
    this.renderer = renderer; this.options = options; this.scene = options.scene; this.camera = options.camera;
    this.picture = new THREE.StorageTexture(4, 4);
    this.picture.type = THREE.HalfFloatType;
    this.picture.generateMipmaps = false;
    this.screen = new THREE.RenderPipeline(renderer, texture(this.picture));
    this.ready = this.load().then(() => true, e => { this.stats.reason = e instanceof Error ? e.message : String(e); return false; });
  }

  private async load() {
    const { model, samples, maxShaderMs = 40 } = this.options;
    await this.renderer.init();
    const device = nativeBackend(this.renderer).device as NeuralDevice | undefined;
    if (!device) throw Error("neural shading needs WebGPU");
    if (device.limits.maxColorAttachmentBytesPerSample < NEURAL_LIMITS.maxColorAttachmentBytesPerSample) throw Error("create the renderer with { requiredLimits: NEURAL_LIMITS }");
    const file = parseModel(typeof model === "string" ? await fetched(model) : model);
    let units = this.options.units ?? (device.neural ? "neural-engine" : "shaders"), network: Network | undefined;
    if (units !== "shaders") {
      if (!device.neural) throw Error("Core ML cannot be reached from here");
      try { network = await device.neural.load(file.spec, file.weights, units); } catch (e) { if (this.options.units || !file.net) throw e; units = "shaders"; }
    }
    if (!network) {
      if (!file.net) throw Error("this network is for Core ML only: export it again");
      network = await ShaderNetwork.load(device, file.net, file.weights, file.width / CELL, file.height / CELL);
      const ms = network.state()[0]!.ms;
      if (ms > maxShaderMs) { network.destroy(); throw Error(`the network takes ${Math.round(ms)} ms on this GPU`); }
    }
    const { input, output } = network;
    if (this.disposed) { network.destroy(); return; }
    if (input.channels !== channels(file.layout) || output.channels !== OUTPUTS || input.width !== output.width || input.height !== output.height) {
      network.destroy();
      throw Error(`the network does not fit its layout: ${input.channels} to ${output.channels} channels`);
    }
    const width = input.width * CELL, height = input.height * CELL;
    this.picture.setSize(width, height, 1);
    this.renderer.initTexture(this.picture);
    this.inputs = new NeuralInputs(this.renderer, file.layout, width, height, samples);
    this.albedo = network.slots.map(() => device.createTexture({ label: "ThreeRT neural albedo", size: [width, height], format: "rgba8unorm", usage: 0x04 | 0x02 }));
    this.unpack = device.createComputePipeline({ label: "ThreeRT neural picture", layout: "auto", compute: { module: device.createShaderModule({ code: unpackShader(input.width, input.height, output.stride) }) } });
    this.file = file;
    this.network = network;
    Object.assign(this.stats, { reason: "the first picture is on its way", placement: network.placement, units });
  }

  get name() { return this.file?.name; }

  /** Starts the network on this view and shows the newest picture that it has finished, which is that of the frame before.
   *  False: nothing is shown, and the caller draws the view as ever. */
  render(scene: THREE.Object3D, camera: THREE.Camera): boolean {
    if (!this.network) return false;
    if (!this.enabled) {
      if (!this.still) { this.since = Math.max(...this.runs); this.shown = 0; }
      Object.assign(this.stats, { active: false, reason: "off" });
      return false;
    }
    if (scene !== (this.scene ??= scene) || camera !== (this.camera ??= camera)) return false;
    let s: Slot | undefined;
    try { this.take(); s = this.free(); } catch (e) { this.fail(e); return false; }
    if (s && !this.still) this.start(s, scene, camera);
    else this.stats.waited++;
    if (!this.shown) return false;
    this.screen.render();
    return true;
  }

  /** The picture of this very view, however long it takes: for stills and recordings. */
  async renderAsync(scene: THREE.Object3D, camera: THREE.Camera): Promise<boolean> {
    await this.ready;
    while (this.still) await pause();
    this.still = true;
    try {
      let s: Slot | undefined;
      while (this.network && !(s = this.free())) await pause();
      if (!this.network) return false;
      const run = this.start(s!, scene, camera);
      while (this.shown < run) { await pause(); if (!this.network) return false; try { this.take(); } catch (e) { this.fail(e); return false; } }
      this.screen.render();
      return true;
    } finally { this.still = false; }
  }

  /** Core ML has stopped: the application goes on without. */
  private fail(e: unknown) {
    Object.assign(this.stats, { active: false, reason: e instanceof Error ? e.message : String(e) });
    this.close();
  }

  private free() {
    const state = this.network!.state();
    return this.network!.slots.find(s => !state[s.index]!.busy && state[s.index]!.run === this.runs[s.index]);
  }

  private start(s: Slot, scene: THREE.Object3D, camera: THREE.Camera) {
    const inputs = this.inputs!, device = nativeBackend(this.renderer).device!, conditions = this.options.conditions?.();
    inputs.draw(scene, camera);
    const e = device.createCommandEncoder({ label: "ThreeRT neural albedo" });
    e.copyTextureToTexture({ texture: inputs.texture(1) }, { texture: this.albedo[s.index]! }, [inputs.width, inputs.height]);
    device.queue.submit([e.finish()]);
    inputs.pack(s.input, this.network!.input.stride, camera, conditions);
    return this.runs[s.index] = this.network!.run(s);
  }

  /** Makes a picture of the newest finished run, if that is not the one that is shown. */
  private take() {
    const { network, stats } = this, state = network!.state();
    let newest = -1;
    for (const [i, { run }] of state.entries()) if (run > Math.max(this.shown, this.since) && run === this.runs[i] && (newest < 0 || run > state[newest]!.run)) newest = i;
    if (newest < 0) return;
    const device = nativeBackend(this.renderer).device!, { width, height } = network!.output;
    let group = this.groups.get(newest);
    if (!group) {
      const picture = (nativeBackend(this.renderer) as any).get(this.picture).texture as GPUTexture;
      this.groups.set(newest, group = device.createBindGroup({ layout: this.unpack!.getBindGroupLayout(0), entries: [
        { binding: 0, resource: this.albedo[newest]!.createView() }, { binding: 1, resource: { buffer: network!.slots[newest]!.output } }, { binding: 2, resource: picture.createView() },
      ] }));
    }
    const e = device.createCommandEncoder({ label: "ThreeRT neural picture" }), p = e.beginComputePass();
    p.setPipeline(this.unpack!);
    p.setBindGroup(0, group);
    p.dispatchWorkgroups(Math.ceil(width * CELL / 8), Math.ceil(height * CELL / 8));
    p.end();
    device.queue.submit([e.finish()]);
    this.shown = state[newest]!.run;
    Object.assign(stats, { active: true, reason: "", networkMs: state[newest]!.ms, runs: this.shown });
  }

  private close() {
    this.network?.destroy();
    this.network = undefined;
    this.inputs?.dispose();
    for (const t of this.albedo) t.destroy();
    this.groups.clear();
  }
  dispose() {
    this.disposed = true;
    this.close();
    this.picture.dispose();
    this.screen.dispose();
  }
}
async function fetched(address: string) {
  const answer = await fetch(address);
  if (!answer.ok) throw Error(`${address}: ${answer.status}`);
  return answer.arrayBuffer();
}
const pause = () => new Promise<void>(resolve => setTimeout(resolve, 1));

/** From here on `renderer.render(scene, camera)` to the screen shows what the network makes of the view. Where nothing can
 *  run it, and until it is loaded, it draws as before. */
export function enableNeuralShading(renderer: THREE.WebGPURenderer, options: NeuralShadingOptions): NeuralShading {
  const shading = new NeuralShading(renderer, options), draw = renderer.render;
  let inside = false;
  const render = function (this: unknown, scene: THREE.Object3D, camera: THREE.Camera) {
    if (inside || renderer.getRenderTarget() || renderer.getMRT() || !(scene as THREE.Scene).isScene || !(camera as THREE.PerspectiveCamera).isPerspectiveCamera) return draw.call(renderer, scene, camera);
    inside = true;
    try { if (shading.render(scene, camera)) return; } finally { inside = false; }
    return draw.call(renderer, scene, camera);
  } as typeof renderer.render;
  renderer.render = render;
  const dispose = shading.dispose.bind(shading);
  shading.dispose = () => { if (renderer.render === render) renderer.render = draw; dispose(); };
  return shading;
}
