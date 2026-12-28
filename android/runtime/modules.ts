// The catalog holds offsets, symbol names and digests, never a game's source or art.
// Offsets index UTF-16 code units in the *verified* publisher module. No game-specific regexes.
export type Edit = [start: number, end: number, code: string];
export interface ModulePlan {
  sha256: string;
  length: number;
  edits: Edit[];
  imports?: string[];
  /** Literal specifiers resolved by the reviewed import map, relative to the origin. */
  resolutions?: Record<string, string>;
  exports?: [string, string][];
  path?: 'migrated' | 'webgpu';
  referenceOffset?: number;
}
export type Modules = Record<string, ModulePlan>;

// Keep the packaged base plan immutable. Optional edits share the same
// source offsets and must pass the same overlap and length checks.
export function withEdits(plan:ModulePlan, additions:Edit[]):ModulePlan {
  return {...plan, edits:[...plan.edits,...additions].sort((a,b)=>a[0]-b[0]||b[1]-a[1])};
}

export function applyPlan(source:string, plan:ModulePlan) {
  if (source.length !== plan.length) throw Error('Invalid module length');
  const segments:string[]=[];
  let offset=0;
  for(const [start,end,code] of plan.edits){
    if(start<offset || start>end || end>source.length) throw Error('Invalid module offsets');
    segments.push(source.slice(offset,start), code);
    offset=end;
  }
  segments.push(source.slice(offset));
  // Retain live bindings for code accessing the namespace (especially import()).
  for(const [name,local] of plan.exports??[]){
    segments.push('\nObject.defineProperty(__trtNS,'+JSON.stringify(name)+',{enumerable:true,get:()=>'+local+'});');
  }
  return segments.join('');
}

/** The body of the function a module is evaluated as: `new Function(...PARAMETERS, body)`. */
export const PARAMETERS = ['__trtMeta','__trtDeps','__trtNS','__trtLoad'];
export const moduleBody = (source:string, plan:ModulePlan) => '"use strict";\n'+applyPlan(source,plan);

const AsyncFunction = Object.getPrototypeOf(async()=>{}).constructor;
type Namespace = Record<string,unknown>;
interface Linked {
  url: string;
  path: string;
  plan: ModulePlan;
  deps: Linked[];
  resolve: (specifier: string) => string;
  namespace: Namespace;
  prepared?: Promise<void>;
  evaluate?: Function;
  failed?: {error: unknown};
  result?: Promise<void> | null;
}

export function moduleLoader(baseUrl:string, plans:Modules,
    verifiedRead:(url:string,sha:string)=>Promise<string>) {
  const base=new URL('.',baseUrl).href;
  const origin=new URL(base).origin+'/';
  const cache=new Map<string,Linked>();
  // Build the static closure before starting any work. Dynamic imports
  // have independent closures and share the same module instances.
  function link(url:string, active:Set<string>):Linked {
    if(active.has(url))throw Error('Cyclic static imports require a bundled entry');
    const existing=cache.get(url);
    if(existing)return existing;
    const path=url.startsWith(base)?url.slice(base.length):url.slice(origin.length-1);
    const plan=url.startsWith(origin)&&Object.hasOwn(plans,path)?plans[path]:null;
    if(!plan)throw Error('Unknown module '+path.slice(0,100));
    const resolve=(s:string)=>new URL(plan.resolutions&&Object.hasOwn(plan.resolutions,s)?plan.resolutions[s]:s,url).href;
    active.add(url);
    const deps=(plan.imports??[]).map(spec=>link(resolve(spec),active));
    active.delete(url);
    const record={url,path,plan,deps,resolve,namespace:Object.create(null)};
    cache.set(url,record);
    return record;
  }
  async function prepare(record:Linked) {
    const {url,plan,path}=record;
    const source=await verifiedRead(url,plan.sha256);
    const body=moduleBody(source,plan);
    // A host whose page was compiled before (tools/tsn/build.ts) has the function already. It throws for a body that is
    // not part of its build.
    const compiled=(globalThis as any).__native?.sys?.compiled;
    if(compiled){record.evaluate=compiled(body,path);return;}
    const args=[...PARAMETERS,body+'\n//# sourceURL='+url];
    try {
      // Synchronous modules run to completion in dependency order. A
      // top-level await suspends its own branch without blocking siblings.
      record.evaluate=new Function(...args);
    } catch(error) {
      if(!(error instanceof SyntaxError))throw error;
      try {record.evaluate=new AsyncFunction(...args);}
      catch(error){throw Error('Module '+path+' · '+String(error)+' · line '+(error as any)?.line);}
    }
  }
  function execute(record:Linked):Promise<void>|null {
    if(record.failed)throw record.failed.error;
    if(record.result!==undefined)return record.result;
    const {deps,namespace,url,resolve}=record;
    function run():Promise<void>|null {
      const evaluate=record.evaluate!;
      record.evaluate=undefined;
      const pending=evaluate(Object.freeze({url,resolve}),deps.map(dep=>dep.namespace),namespace,
        (spec:string)=>load(resolve(spec)));
      if(pending)return pending.then(()=>{Object.freeze(namespace);});
      Object.freeze(namespace);
      return null;
    }
    try {
      const waiting=deps.map(execute).filter(Boolean);
      record.result=waiting.length ? Promise.all(waiting).then(()=>run()??undefined) : run();
      // A later sibling may throw synchronously before its parent can
      // subscribe to this branch. Keep the original rejection for importers.
      record.result?.catch(()=>{});
      return record.result;
    } catch(error) {
      record.failed={error};
      throw error;
    }
  }
  async function load(url:string) {
    const entry=link(url,new Set());
    const closure=new Set([entry]);
    for(const node of closure)for(const dep of node.deps)closure.add(dep);
    // Concurrent network reads may finish in any order. No body executes
    // until all static dependencies have been verified and parsed.
    await Promise.all(Array.from(closure,node=>node.prepared??=prepare(node)));
    await execute(entry);
    return entry.namespace;
  }
  return async (entry:string)=>load(new URL(entry,base).href);
}
