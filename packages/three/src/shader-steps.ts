// Builds the shaders of a draw in steps, so that they can be spread over frames.
//
// Three translates a node material in one go, in the first draw that needs it. For a large material this takes a good part
// of a frame on the main thread. `NodeBuilder.build` already works in stages, and between two statements of a shader
// everything it knows is in the builder. This runs the same stages and stops there. The text is the same.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";

const { getCurrentStack, setCurrentStack } = TSL as unknown as { getCurrentStack(): object | null; setCurrentStack(stack: object | null): void };

type Stage = "setup" | "analyze" | "generate";
type ShaderStage = "fragment" | "vertex" | "compute";
interface NodeData {
  forceDeclaration?: boolean; assign?: boolean; statement?: boolean;
  stages?: Partial<Record<ShaderStage, ({ isStackNode?: boolean } | null)[]>>;
}
interface FlowNode {
  isStackNode?: boolean; isVarNode?: boolean; assignable?: boolean;
  build(builder: Builder, output?: unknown): unknown;
  getNodeType(builder: Builder): string;
  isDeadCode(builder: Builder): boolean;
}
interface Stack extends FlowNode {
  nodes: FlowNode[];
  outputNode: FlowNode | null;
  _setupInspector(builder: Builder): void;
  _buildNode(builder: Builder, node: FlowNode, output?: unknown): void;
}
interface Flow { code: string; result?: unknown }
/** The part of `NodeBuilder` that `build` uses. */
export interface Builder {
  context: { position?: { isNode?: boolean }; nodeBlock?: unknown };
  flowNodes: Record<ShaderStage, FlowNode[]>;
  flowsData: { set(node: object, flow: Flow): void };
  flow: Flow;
  shaderStage: ShaderStage | null;
  objectSpecific: boolean;
  getDataFromNode(node: object, stage?: "any"): NodeData;
  getNodeProperties(node: object): { callsFunction?: boolean };
  isContextAssign(): boolean;
  setActiveStack(stack: object): void;
  removeActiveStack(stack: object): void;
  prebuild(): void;
  setBuildStage(stage: Stage | null): void;
  setShaderStage(stage: ShaderStage | null): void;
  flowNodeFromShaderStage(stage: ShaderStage, node: unknown): unknown;
  flowNode(node: FlowNode): unknown;
  buildCode(): void;
  buildUpdateNodes(): void;
}
interface State { usedTimes: number }
interface RenderObject { material: THREE.Material; onDispose: (() => void) | null; getBindings(): unknown[] }
interface Nodes {
  get(object: object): { nodeBuilderState?: State };
  nodeBuilderCache: Map<unknown, State>;
  getForRenderCacheKey(object: RenderObject): unknown;
  _createNodeBuilder(object: RenderObject, material: THREE.Material): Builder;
  _createNodeBuilderState(builder: Builder): State;
}
type DirectDraw = (object: THREE.Object3D, material: THREE.Material, scene: unknown, camera: unknown, lights: unknown, group: unknown,
  clipping: unknown, id?: string | null) => void;
interface Renderer {
  _nodes?: Nodes;
  _objects?: { get(...args: unknown[]): RenderObject };
  _currentRenderContext: unknown;
  _handleObjectFunction: DirectDraw;
}

/** The same order in every stage. */
const shaders = ["fragment", "vertex", "compute"] as const;

/** Whether a value that can be assigned never was. It is generated where it is used. */
const expression = (builder: Builder, node: FlowNode) => {
  if (node.assignable !== true) return false;
  const data = builder.getDataFromNode(node);
  return data.forceDeclaration !== true && data.assign !== true && data.statement !== true;
};
const dead = (builder: Builder, node: FlowNode) => builder.getNodeProperties(node).callsFunction !== true && node.isDeadCode(builder);
const isStack = (node: FlowNode): node is Stack => node.isStackNode === true && !!(node as Stack).outputNode;

/** `StackNode.build` for the stack that is the body of a shader. Only the one of a function has unused calls. */
function* stackSteps(builder: Builder, stack: Stack, stage: Stage, output?: unknown): Generator<void, unknown> {
  // This one is of the whole page, and other shaders are built between two steps.
  const inside = <T>(work: () => T): T => {
    const previous = getCurrentStack();
    setCurrentStack(stack);
    try {
      return work();
    } finally {
      setCurrentStack(previous);
    }
  };
  stack._setupInspector(builder);
  builder.setActiveStack(stack);
  if (stage === "analyze") {
    // The reads of a value count before what assigns it. Until no statement is added.
    inside(() => stack.outputNode!.build(builder));
    yield;
    const known = new Set<FlowNode>();
    for (let more = true; more;) {
      more = false;
      for (let i = stack.nodes.length - 1; i >= 0; i--) {
        const node = stack.nodes[i];
        if (known.has(node) || expression(builder, node) || dead(builder, node)) continue;
        known.add(node);
        more = true;
        inside(() => stack._buildNode(builder, node, stack));
        yield;
      }
    }
    builder.removeActiveStack(stack);
    return;
  }
  // (A statement can put others in front of it.)
  for (let i = 0; i < stack.nodes.length; i++) {
    const node = stack.nodes[i];
    if (expression(builder, node)) continue;
    if (stage === "generate") {
      if (dead(builder, node)) continue;
      const parents = builder.getDataFromNode(node, "any").stages?.[builder.shaderStage!];
      // What only a varying uses.
      if (node.isVarNode && parents?.length === 1 && parents[0]?.isStackNode) continue;
      inside(() => stack._buildNode(builder, node, "void"));
    } else inside(() => stack._buildNode(builder, node));
    yield;
  }
  const result = inside(() => {
    const out = stack.outputNode!;
    // (Three hands on what it was given, which for a setup is nothing.)
    const built = stage === "generate" ? out.build(builder, output) : out.build(builder);
    return stage !== "generate" || out.getNodeType(builder) !== "void" ? built : undefined;
  });
  builder.removeActiveStack(stack);
  return result;
}

/** `NodeBuilder.flowNode` for the same stack. */
function* flowSteps(builder: Builder, stack: Stack): Generator<void, void> {
  const flow: Flow = { code: "" }, previous = builder.flow, type = stack.getNodeType(builder);
  builder.flow = flow;
  flow.result = yield* stackSteps(builder, stack, "generate", type);
  builder.flow = previous;
  builder.flowsData.set(stack, flow);
}

/** `NodeBuilder.build` of Three r188, which stops after each statement of a shader. */
export function* buildSteps(builder: Builder): Generator<void, void> {
  builder.prebuild();
  yield;
  for (const stage of ["setup", "analyze", "generate"] as const) {
    builder.setBuildStage(stage);
    const { position } = builder.context;
    if (position?.isNode) builder.flowNodeFromShaderStage("vertex", position);
    for (const shader of shaders) {
      builder.setShaderStage(shader);
      for (const node of builder.flowNodes[shader]) {
        const apart = isStack(node) && !builder.isContextAssign() && builder.context.nodeBlock === undefined;
        if (stage === "generate") {
          if (apart) yield* flowSteps(builder, node as Stack);
          else builder.flowNode(node);
        } else if (apart) yield* stackSteps(builder, node as Stack, stage);
        else node.build(builder);
        yield;
      }
    }
  }
  builder.setBuildStage(null);
  builder.setShaderStage(null);
  builder.buildCode();
  builder.buildUpdateNodes();
}

/** The shaders that are being built for draws that can wait. */
export class ShaderSteps {
  // Three has another object for a draw that needs another shader, or whose material or geometry was disposed.
  private readonly open = new WeakMap<RenderObject, { version: number; builder: Builder; steps: Generator<void, void> }>();

  /** Has `draw` do its draws if their shaders are there, and otherwise builds those for about `ms`. False if there is more
   * to do. Another version of Three makes them in the draw. */
  draw(renderer: THREE.WebGPURenderer, ms: number, draw: () => void) {
    const r = renderer as unknown as Renderer, { _nodes: nodes, _objects: objects, _handleObjectFunction: direct } = r;
    if (THREE.REVISION !== "188" || !nodes || !objects) {
      draw();
      return true;
    }
    const end = performance.now() + ms;
    let done = true;
    r._handleObjectFunction = (...args) => {
      const [object, material, scene, camera, lights, , clipping, id] = args;
      // A transparent material with two sides has two.
      done &&= this.advance(nodes, objects.get(object, material, scene, camera, lights, r._currentRenderContext, clipping, id), end);
      if (done) direct.apply(r, args);
    };
    try {
      draw();
    } finally {
      r._handleObjectFunction = direct;
    }
    return done;
  }

  /** At least one step. True once the draw finds its shaders, or has to build them itself. */
  private advance(nodes: Nodes, object: RenderObject, end: number) {
    const data = nodes.get(object), key = nodes.getForRenderCacheKey(object), { version } = object.material;
    if (data.nodeBuilderState || nodes.nodeBuilderCache.has(key)) return true;
    try {
      let work = this.open.get(object);
      if (!work) this.leaves(nodes, object);
      // An edit starts again.
      if (work?.version !== version) {
        const builder = nodes._createNodeBuilder(object, object.material);
        this.open.set(object, work = { version, builder, steps: buildSteps(builder) });
      }
      while (!work!.steps.next().done) if (performance.now() >= end) return false;
      const state = nodes._createNodeBuilderState(work!.builder);
      state.usedTimes++;
      data.nodeBuilderState = state;
      if (!work!.builder.objectSpecific) nodes.nodeBuilderCache.set(key, state);
    } catch {
      // Three builds it in one go then, and reports what is wrong with it.
    }
    this.open.delete(object);
    return true;
  }

  /** Three takes what is disposed for drawn. It would build the rest of the shaders to find their buffers, and give back
   * the shared ones once too often, so that others lose them. */
  private leaves(nodes: Nodes, object: RenderObject) {
    const { onDispose } = object;
    object.onDispose = () => {
      if (!nodes.get(object).nodeBuilderState) object.getBindings = () => [];
      onDispose?.();
    };
  }
}
