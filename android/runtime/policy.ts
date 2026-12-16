import type {DrawLimits} from './budget.ts';

// Optional renderer extensions are provided by the embedding application.
// No content identifiers or executable strings are read by the renderer.
export interface GeometryBudget {
  ratio: number;
  tolerance: number;
  permissive?: boolean;
  minimumIndices?: number;
}

export interface GeometryPolicy {
  exclude?: (geometry: any) => boolean;
  budget?: (object: any, geometry: any) => GeometryBudget | undefined;
  /** Extra attributes known to be safe when retaining the original vertices. */
  indexedAttributes?: readonly string[];
  /** A changing position buffer is unsafe by default. */
  stableTopology?: (geometry: any) => boolean;
}

export interface RaycastExtension {
  stats: () => Record<string,number> | undefined;
  batch?: {
    readonly active: unknown;
    add: (mesh:any,caster:any,ray:any,entry:any) => boolean;
  } | null;
}

export interface RenderPolicy {
  drawLimits?: DrawLimits;
  geometry?: GeometryPolicy;
  raycast?: (native:any,original:Function,onHits:(count:number)=>void) => RaycastExtension | undefined;
  material?: (local:any,object:any) => boolean;
  directColor?: boolean;
  exposure?: number;
  glossy?: boolean;
  shaderFastMath?: boolean;
  staticBatching?: boolean;
  shadowsOff?: boolean;
  compactChoices?: (material:any,fragment:string) => boolean;
  stableShadows?: boolean;
  discardSamples?: boolean;
  rasterQuality?: 'standard' | 'performance';
  initialize?: (boot: any, report: (data: Record<string,unknown>) => void) => void;
  beforeDisplay?: (renderer: any, boot: any) => void;
  afterDisplay?: (renderer: any, boot: any) => void;
}

const empty: RenderPolicy = Object.freeze({});
export function renderPolicy(boot: any): RenderPolicy {
  return boot?.renderPolicy ?? empty;
}
