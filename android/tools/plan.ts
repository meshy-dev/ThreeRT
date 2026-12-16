// Build-time only. Walk bundler output in memory, check the renderer contract and
// record structural edits. An unknown revision must be inspected before shipping.
import { parse } from 'acorn';
import { ancestor, simple } from 'acorn-walk';
import { createHash } from 'node:crypto';
import { applyPlan, withEdits, type ModulePlan, type Edit } from '../runtime/modules.ts';
export type ExtendPlan = (ast:any, digest:string, edits:Edit[]) => void;

const parseModule=(code:string)=>parse(code,{ecmaVersion:'latest',sourceType:'module'});
const literal=(n:any)=>n.type==='Literal'?n.value:
  n.type==='TemplateLiteral'&&!n.expressions.length?n.quasis[0].value.cooked:null;
const key=(n:any)=>n?.computed?literal(n.property):n?.property?.name;

export function planModule(bytes:Uint8Array, renderer?:string, extend?:ExtendPlan) {
  const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  const ast=parseModule(source);
  const edits:Edit[]=[];
  const imports:string[]=[];
  const exports:[string,string][]=[];
  const children=new Set<string>();
  const classes=new Map<string,{node:any,ctor:any,name:string}>();
  const plan:ModulePlan={length:source.length,sha256:createHash('sha256').update(bytes).digest('hex'),edits};
  function replace(n:any,code:string){
    edits.push([n.start,n.end,code]);
  }
  let statics=0;
  ancestor(ast,{
    ClassExpression(n:any) {
      if(!renderer)return;
      const methods=new Set(n.body.body.map((m:any)=>m.key?.name));
      if(methods.has('fromCubemap')&&methods.has('fromEquirectangular')&&methods.has('fromScene')){
        if(renderer==='webgl')replace(n,'globalThis.THREE.PMREMGenerator');
        else if(renderer==='webgpu'&&methods.has('_applyPMREM')){
          const ctor=n.body.body.find((m:any)=>m.kind==='constructor')?.value;
          if(ctor){
            const at=ctor.body.end-1;
            edits.push([at,at,';globalThis.__threeRTEnvironment?.(this);']);
          }
        }
      }
    },
    MetaProperty(n:any){ if(n.meta.name==='import')replace(n,'__trtMeta'); },
    CallExpression(n:any,path:any[]){
      if(renderer!=='webgl'||key(n.callee)!=='readRenderTargetPixels')return;
      const fn=path.findLast(m=>/Function/.test(m.type));
      if(fn?.async&&path[path.length-2].type!=='AwaitExpression')edits.push([n.start,n.start,'await ']);
    },
    ImportExpression(n:any){
      const path=literal(n.source);
      if(!path)throw Error('Bundle dynamic import specifiers before packaging');
      children.add(path);
      edits.push([n.start,n.source.start,'__trtLoad(']);
    },
    ImportDeclaration(n:any) {
      const path=n.source.value;
      const index=imports.push(path)-1;
      children.add(path);
      const declarations=n.specifiers.map((item:any)=>{
        const name=item.type==='ImportDefaultSpecifier'?'default':item.imported?.name;
        const getter=name===undefined?'':'['+JSON.stringify(name)+']';
        return item.local.name+'=__trtDeps['+index+']'+getter;
      });
      replace(n,declarations.length?'const '+declarations.join(',')+';':';');
    },
    ExportNamedDeclaration(n:any){
      if(n.source)throw Error('Re-exports require bundled modules');
      if(n.declaration){
        edits.push([n.start,n.declaration.start,'']);
        for(const d of n.declaration.declarations??[n.declaration]){
          if(!d.id?.name)throw Error('Destructured export');
          exports.push([d.id.name,d.id.name]);
        }
      }else{
        replace(n,';');
        for(const spec of n.specifiers)exports.push([spec.exported.name,spec.local.name]);
      }
    },
    ExportDefaultDeclaration(n:any){
      const name=n.declaration.id?.name;
      edits.push([n.start,n.declaration.start,name?'':'const __trtDefault=']);
      exports.push(['default',name??'__trtDefault']);
    },
    ExportAllDeclaration(){throw Error('Bundle star exports before packaging');},
    StaticBlock(n:any){
      // WebKit 2.36 has static fields but lacks class static blocks.
      const start=source.indexOf('{',n.start);
      edits.push([n.start,start,'static __trtBlock'+statics+++'=(()=>']);
      edits.push([n.end,n.end,')();']);
    },
    AssignmentExpression(n:any,path:any[]){
      const name=key(n.left);
      if(n.left.object?.type!=='ThisExpression'||!/^is(?:Mesh|Mesh(?:Lambert|Standard|Physical|Phong)NodeMaterial|RenderPipeline|PassNode|WebGLRenderer|WebGLRenderTarget|WebGPUBackend|WebGLBackend|WebGPURenderer|(?:Point|Directional|Spot|RectArea|Ambient|Hemisphere)Light|LightProbe)$/.test(name))return;
      const cls=path.findLast(m=>m.type==='ClassExpression'||m.type==='ClassDeclaration');
      if(!cls)return;
      const parent=path[path.indexOf(cls)-1];
      const varName=parent?.id?.name??cls.id?.name;
      const ctor=cls.body.body.find((m:any)=>m.kind==='constructor')?.value;
      if(!varName||!ctor)return;
      if(classes.has(name))throw Error('Ambiguous Three.js class '+name);
      classes.set(name,{node:cls,ctor,name:varName});
    }
  } as any);
  const additions:Edit[]=[];
  extend?.(ast,plan.sha256,additions);
  if(imports.length)plan.imports=imports;
  if(exports.length)plan.exports=exports;
  if(renderer){
    for(const [marker,cls] of classes){
      if(!marker.endsWith('NodeMaterial'))continue;
      if(cls.node.type!=='ClassExpression')throw Error('Expected a bundled node material');
      edits.push([cls.node.start,cls.node.start,'globalThis.__threeRTShade('+JSON.stringify(marker)+',']);
      edits.push([cls.node.end,cls.node.end,')']);
    }
    for(const marker of ['isRenderPipeline','isPassNode']){
      const cls=classes.get(marker);
      if(!cls)continue;
      const at=cls.ctor.body.end-1;
      edits.push([at,at,';globalThis.__threeRTGraph(this);']);
    }
    const mesh=classes.get('isMesh');
    if(mesh){
      if(mesh.node.type!=='ClassExpression')throw Error('Expected a bundled Mesh expression');
      // Install a geometry accelerator on the guest's own Mesh, even when it
      // has a second copy of core and its own custom raycast implementation.
      edits.push([mesh.node.start,mesh.node.start,'globalThis.__threeRTMesh(']);
      edits.push([mesh.node.end,mesh.node.end,')']);
    }
    const gl=classes.get('isWebGLRenderer');
    const gpu=classes.get('isWebGPURenderer');
    const backend=classes.get('isWebGPUBackend');
    const oldBackend=classes.get('isWebGLBackend');
    const target=classes.get('isWebGLRenderTarget');
    function substitute(cls:NonNullable<typeof gl>,expr:string) {
      if(cls.node.type!=='ClassExpression')throw Error('Expected a bundled class expression');
      replace(cls.node,expr);
    }
    if(target){
      if(target.node.superClass?.type!=='Identifier')throw Error('No common RenderTarget class');
      substitute(target,target.node.superClass.name);
    }
    if(renderer==='webgl'&&gl&&!gpu){
      plan.path='migrated';
      plan.referenceOffset=gl.ctor.body.end-1;
      substitute(gl,'globalThis.__threeRTCreateRenderer');
      // Lights in builds that imported three/core do not have r187's node class registrations.
      for(const [marker,cls] of classes){
        if(!marker.endsWith('Light')&&marker!=='isLightProbe')continue;
        const pos=cls.ctor.body.end-1;
        edits.push([pos,pos,';this._lightNode=globalThis.THREE.'+marker.slice(2)+'.prototype._lightNode;']);
      }
    }else if(renderer==='webgpu'&&gpu&&!gl&&oldBackend&&backend){
      plan.path='webgpu';
      plan.referenceOffset=gpu.ctor.body.end-1;
      substitute(oldBackend,'null');
      let found=false;
      simple(gpu.ctor.body,{ConditionalExpression(n:any){
        if(key(n.test)!=='forceWebGL')return;
        const select=n.alternate.expressions?.find((v:any)=>v.type==='AssignmentExpression'&&v.right.name===backend.name);
        if(select?.left.type!=='Identifier')throw Error('Unexpected Three.js backend selector');
        replace(n,'('+select.left.name+'='+backend.name+')');
        found=true;
      }});
      if(!found)throw Error('WebGPU backend was not selected');
      const pos=gpu.ctor.body.end-1;
      edits.push([pos,pos,';globalThis.__threeRTConfigure(this);']);
    } else throw Error('Unsupported renderer graph '+JSON.stringify([...classes.keys()]));
  }
  edits.sort((a,b)=>a[0]-b[0]||b[1]-a[1]);
  // A replaced class may contain its own static blocks or import.meta reads.
  let previous=-1;
  plan.edits=edits.filter(([start,end])=>{
    if(start<previous) {
      if(end>previous)throw Error('Conflicting module transformations');
      return false;
    }
    previous=end;
    return true;
  });
  const result=applyPlan(source,plan);
  const checked=parseModule(result);
  simple(checked,{
    CallExpression(n:any){
      if(key(n.callee)==='getContext'&&n.arguments[0]&&/^webgl2?$/.test(literal(n.arguments[0])))throw Error('Unconverted GL context');
    },
    AssignmentExpression(n:any){
      if(n.left.object?.type==='ThisExpression'&&/^isWebGL(?:Backend|Renderer)$/.test(key(n.left)))throw Error('Unconverted GL renderer');
    }
  });
  // Verify the plain path and the optional adapter independently. The APK
  // only ships the extra edits in the matching adapter's JavaScript.
  if (additions.length) parseModule(applyPlan(source,withEdits(plan,additions)));
  return {plan,children,additions};
}
