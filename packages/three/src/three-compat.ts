/// <reference types="@webgpu/types" />
// r187 integration points absent from the public types. Keep feature tests
// here so a changed Three implementation can decline an optional operation.
import * as T from "three/webgpu";
import type { DirectLight as Light } from "./hybrid-lights.ts";
import type { ReconstructionAPI } from "./hybrid-reconstruction.ts";

// A shader builder can throw a full source dump or a non-Error value.
export function failureDetail(cause: unknown, limit = 240) {
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "unexpected error";
  return detail.replace(/\s+/g, " ").slice(0, limit);
}

export type Analytic = T.AnalyticLightNode<T.Light>;
export type Registered = new (light: T.Light) => Analytic;

export function registeredLightNode(light: T.Light): Registered | undefined {
  const ctor = (light as T.Light & { _lightNode?: Registered })._lightNode;
  if (
    typeof ctor === "function" &&
    ctor.prototype instanceof T.AnalyticLightNode &&
    ctor.prototype.setup !== T.AnalyticLightNode.prototype.setup
  )
    return ctor;
}

interface RendererFrame {
  time?: number;
  frameId: number;
  updateBeforeMap?: WeakMap<object, { frameId: number }>;
}

function rendererFrame(renderer: T.WebGPURenderer) {
  return (renderer as T.WebGPURenderer & { _nodes?: { nodeFrame?: RendererFrame } })._nodes?.nodeFrame;
}

// r187 schedules PassNode once per frame. Changing MSAA and repainting in
// that frame would bind the old depth view. Expire only this producer.
export function invalidatePassSamples(renderer: T.WebGPURenderer, pass: T.PassNode) {
  const frame = rendererFrame(renderer);
  const cache = frame?.updateBeforeMap;
  if (frame && cache?.get(pass)?.frameId === frame.frameId) cache.delete(pass);
}

export interface RayScene extends ReconstructionAPI {
  readonly library: string;
  readonly radianceLibrary?: string;
  readonly version: number;
  begin(): void;
  readonly changes: number;
  readonly blasCount?: number;
  readonly blasRefits?: number;
  readonly blasQualityRebuilds?: number;
  readonly blasSampled?: number;
  readonly tlasRefit?: boolean;
  readonly supportsSections?: boolean;
  profileHybrid?(pass: object): void;
  prepareShader?(descriptor: { code: string; label: string }): Promise<GPUShaderModule>;
  vertexInputLimit?(shader: string): number;
  retain?(slot: number): void;
  /** Mark a run of unchanged copies and return the highest slot visited. */
  retainRange?(slots: Int32Array, start: number, end: number): number;
  add(
    key: number,
    position: GPUBuffer,
    vertices: number,
    positionVersion: number,
    index: GPUBuffer | null,
    indices: number,
    indexSize: number,
    indexVersion: number,
    mask: number,
    world: ArrayLike<number>,
    sections?: Uint32Array,
    deforming?: boolean
  ): number;
  build(): number;
  destroy(): void;
}

export interface NativeBackend {
  device?: GPUDevice & { createRayScene?(): RayScene };
  get(a: T.BufferAttribute): { buffer: GPUBuffer };
  get(t: T.Texture): { texture: GPUTexture };
}

export function nativeBackend(renderer: T.WebGPURenderer) {
  return renderer.backend as unknown as NativeBackend;
}

// Update off-camera casters and storage through Three's own manager. r187
// uses AttributeType.VERTEX / INDEX / STORAGE = 1 / 2 / 3.
export function attributeBuffer(renderer: T.WebGPURenderer, attribute: T.BufferAttribute, type: 1 | 2 | 3) {
  const { _attributes } = renderer as T.WebGPURenderer & {
    _attributes: { update(attribute: T.BufferAttribute, type: 1 | 2 | 3): void };
  };
  _attributes.update(attribute, type);
  return nativeBackend(renderer).get(attribute).buffer;
}

export function rendererTime(renderer: T.WebGPURenderer) {
  const frame = rendererFrame(renderer);
  return frame?.time ?? performance.now() / 1000;
}

export type Context = T.WebGPURenderer["contextNode"];
export type Shadow = { light: Light; baseColorNode: T.Node<"vec3">; shadowColorNode: T.Node<"vec3"> };
export type Builder = {
  renderer: T.WebGPURenderer;
  material: T.Material;
  object: T.Object3D;
  scene: T.Scene;
  camera: T.Camera;
};
export type LightingHooks = {
  getShadow?(light: Shadow, builder: Builder): T.Node<"vec3">;
  getGI?(input: T.Node<"vec3"> | null, builder: Builder): T.Node<"vec3"> | null;
  getAO?(input: T.Node<"float"> | null, builder: Builder): T.Node<"float"> | null;
  getOutput?(input: T.Node<"vec4">, builder: Builder): T.Node<"vec4">;
};
// ContextNode.getFlowContextData is part of r187, missing in its declarations.
export function flow(node: Context) {
  return (node as Context & { getFlowContextData(): LightingHooks }).getFlowContextData();
}

export type ShadowGraphs = {
  colorNode: T.Node | null;
  depthNode: T.Node | null;
  positionNode: T.Node | null;
};
type ShadowRenderer = T.WebGPURenderer & { _getShadowNodes?(source: T.Material): ShadowGraphs };

export function mapShadowGraphs(
  renderer: ShadowRenderer,
  map: (source: T.Material, base: ShadowGraphs) => ShadowGraphs
) {
  const original = renderer._getShadowNodes;
  if (!original) return () => {};
  const own = Object.hasOwn(renderer, "_getShadowNodes");
  function graphs(this: ShadowRenderer, source: T.Material) {
    return map(source, original!.call(this, source));
  }
  renderer._getShadowNodes = graphs;
  return () => {
    if (renderer._getShadowNodes !== graphs) return;
    if (own) renderer._getShadowNodes = original;
    else Reflect.deleteProperty(renderer, "_getShadowNodes");
  };
}

// Use the render object's own builder cache, as in r187 getShaderAsync.
// Only the current render context has the exact MRT, camera and light list.
// Do not submit a synthetic draw, update uniforms or run render callbacks.
export function prepareNodeState(
  renderer: T.WebGPURenderer,
  mesh: T.Mesh,
  material: T.Material,
  scene: T.Scene,
  camera: T.Camera,
  lights: unknown,
  pass: string
) {
  const { _objects, _currentRenderContext: context, _currentRenderBundle, _currentSourceMaterial } = renderer as unknown as {
    _objects?: { get(...args: unknown[]): { getNodeBuilderState?(): unknown } };
    _currentRenderContext?: { clippingContext?: object };
    _currentRenderBundle?: object;
    _currentSourceMaterial?: T.Material;
  };
  if (!context?.clippingContext || typeof _objects?.get !== "function" || _currentRenderBundle || _currentSourceMaterial)
    return false;
  const draw = _objects.get(mesh, material, scene, camera, lights, context, context.clippingContext, pass);
  return typeof draw?.getNodeBuilderState === "function" && !!draw.getNodeBuilderState();
}
