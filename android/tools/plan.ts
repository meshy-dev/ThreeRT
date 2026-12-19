// Build-time only. Walk bundler output in memory, check the renderer contract and
// record structural edits. An unknown revision must be inspected before shipping.
import { parse } from 'acorn';
import { ancestor, simple } from 'acorn-walk';
import { createHash } from 'node:crypto';
import { applyPlan, type ModulePlan, type Edit } from '../runtime/modules.ts';
import { planCenterTree, planTriangleBounds } from './center-tree.ts';
import { planRotation } from './rotation.ts';
import { planSpatialQuery, planSegmentList } from './spatial.ts';

const parseModule=(code:string)=>parse(code,{ecmaVersion:'latest',sourceType:'module'});
const literal=(n:any)=>n.type==='Literal'?n.value:
  n.type==='TemplateLiteral'&&!n.expressions.length?n.quasis[0].value.cooked:null;
const key=(n:any)=>n?.computed?literal(n.property):n?.property?.name;

// Keep normal allocation in the same Three.js realm. Only recognize the
// standard BufferGeometry method with a vec3 Float32 output and the usual
// final normalization. Unrecognized implementations run as written.
function planNormals(cls:any, edits:Edit[]) {
  const method = cls.body.body.find((m:any) => m.key?.name === 'computeVertexNormals');
  if (!method?.value?.body || method.static || method.value.params.length) return;
  const body = method.value.body;
  const constructors = new Set<string>(), locals = new Set<string>();
  let normalize = false;
  simple(body, {
    NewExpression(n:any) {
      const [array, size] = n.arguments;
      if (n.callee.type === 'Identifier' && array?.type === 'NewExpression' &&
          array.callee.name === 'Float32Array' && size?.value === 3) constructors.add(n.callee.name);
    },
    VariableDeclarator(n:any) { if (n.id.name) locals.add(n.id.name); },
    CallExpression(n:any) {
      if (n.callee.object?.type === 'ThisExpression' && key(n.callee) === 'normalizeNormals') normalize = true;
    },
  });
  const [ctor] = constructors;
  if (constructors.size !== 1 || !normalize || locals.has(ctor)) return;
  const start = body.start + 1;
  edits.push([start,start,'if(globalThis.__threeRTNormals?.(this,' + ctor + '))return;']);
}

// "auto" instruments a graph member, which need not contain the renderer.
// Supplying a specific backend still asserts ownership for a single bundle.
export function planModule(bytes:Uint8Array, renderer?:string,
    {migratedGraph = false, versionedQueries = false} = {}) {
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
  const environments:any[]=[];
  const reads:number[]=[];
  function environment(n:any) {
    if(versionedQueries)planTriangleBounds(n,edits);
    if(!renderer)return;
    const methods=new Set(n.body.body.map((m:any)=>m.key?.name));
    if(methods.has('fromCubemap')&&methods.has('fromEquirectangular')&&methods.has('fromScene'))
      environments.push({node:n,webgpu:methods.has('_applyPMREM')});
  }
  const dependency=(name:string)=>{
    children.add(name);
    return imports.push(name)-1;
  };
  const exported=(n:any)=>n.name??n.value;
  let statics=0;
  ancestor(ast,{
    FunctionDeclaration(n:any){if(versionedQueries)planCenterTree(n,edits);},
    ForStatement(n:any,path:any[]){
      if(versionedQueries)planSpatialQuery(n,edits,source,path);
      if(renderer)planRotation(n,edits);
    },
    ForOfStatement(n:any){ if(versionedQueries)planSegmentList(n,edits,source); },
    ClassExpression:environment,
    ClassDeclaration:environment,
    MetaProperty(n:any){ if(n.meta.name==='import')replace(n,'__trtMeta'); },
    CallExpression(n:any,path:any[]){
      const parent=path[path.length-2];
      if(key(n.callee)==='getContext'&&n.arguments.length===1&&/^webgl2?$/.test(literal(n.arguments[0]))){
        // A detached canvas used solely for capability detection gets the
        // browser's unsupported result. Do not translate rendering calls.
        const canvas=n.callee.object;
        const probe=canvas?.type==='CallExpression'&&key(canvas.callee)==='createElement'&&
          canvas.callee.object?.name==='document'&&canvas.arguments.length===1&&literal(canvas.arguments[0])==='canvas';
        const next=path[path.length-3]?.declarations?.find((d:any)=>d.start>parent.end);
        const lookup=next?.init?.expression?.callee;
        const optionalInfo=parent.type==='VariableDeclarator'&&parent.init===n&&parent.id.type==='Identifier'&&
          lookup?.optional&&key(lookup)==='getExtension'&&lookup.object?.name===parent.id.name;
        if(probe&&(parent.type==='UnaryExpression'&&parent.operator==='!'||optionalInfo))replace(n,'null');
      }
      if(key(n.callee)!=='readRenderTargetPixels')return;
      const fn=path.findLast(m=>/Function/.test(m.type));
      if(fn?.async&&parent.type!=='AwaitExpression')reads.push(n.start);
    },
    ImportExpression(n:any){
      const path=literal(n.source);
      if(!path)throw Error('Bundle dynamic import specifiers before packaging');
      children.add(path);
      edits.push([n.start,n.source.start,'__trtLoad(']);
    },
    ImportDeclaration(n:any) {
      const path=n.source.value;
      const index=dependency(path);
      const declarations=n.specifiers.map((item:any)=>{
        const name=item.type==='ImportDefaultSpecifier'?'default':item.imported&&exported(item.imported);
        const getter=name===undefined?'':'['+JSON.stringify(name)+']';
        return item.local.name+'=__trtDeps['+index+']'+getter;
      });
      replace(n,declarations.length?'const '+declarations.join(',')+';':';');
    },
    ExportNamedDeclaration(n:any){
      if(n.source){
        const index=dependency(n.source.value);
        replace(n,';');
        for(const spec of n.specifiers)
          exports.push([exported(spec.exported),'__trtDeps['+index+']['+JSON.stringify(exported(spec.local))+']']);
        return;
      }
      if(n.declaration){
        edits.push([n.start,n.declaration.start,'']);
        for(const d of n.declaration.declarations??[n.declaration]){
          if(!d.id?.name)throw Error('Destructured export');
          exports.push([d.id.name,d.id.name]);
        }
      }else{
        replace(n,';');
        for(const spec of n.specifiers)exports.push([exported(spec.exported),exported(spec.local)]);
      }
    },
    ExportDefaultDeclaration(n:any){
      const name=n.declaration.id?.name;
      edits.push([n.start,n.declaration.start,name?'':'const __trtDefault=']);
      exports.push(['default',name??'__trtDefault']);
    },
    ExportAllDeclaration(n:any){
      const index=dependency(n.source.value);
      if(!n.exported)throw Error('Bundle star exports before packaging');
      exports.push([exported(n.exported),'__trtDeps['+index+']']);
      replace(n,';');
    },
    StaticBlock(n:any){
      // WebKit 2.36 has static fields but lacks class static blocks.
      const start=source.indexOf('{',n.start);
      edits.push([n.start,start,'static __trtBlock'+statics+++'=(()=>']);
      edits.push([n.end,n.end,')();']);
    },
    AssignmentExpression(n:any,path:any[]){
      const name=key(n.left);
      const matrix=name==='isMatrix4'&&key(n.left.object)==='prototype';
      if(!matrix&&(n.left.object?.type!=='ThisExpression'||!/^is(?:Material|Texture|RenderTarget|BufferAttribute|WebGLCubeRenderTarget|(?:Directional|Point|Spot)LightShadow|Matrix4|Sprite|Line|Points|BufferGeometry|Mesh|Mesh(?:Lambert|Standard|Physical|Phong)NodeMaterial|RenderPipeline|PassNode|WebGLRenderer|WebGLRenderTarget|WebGPUBackend|WebGLBackend|WebGPURenderer|(?:Point|Directional|Spot|RectArea|Ambient|Hemisphere)Light|LightProbe)$/.test(name)))return;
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
  if(imports.length)plan.imports=imports;
  if(exports.length)plan.exports=exports;
  if(renderer){
    const gl=classes.get('isWebGLRenderer');
    const gpu=classes.get('isWebGPURenderer');
    const backend=classes.get('isWebGPUBackend');
    const oldBackend=classes.get('isWebGLBackend');
    const target=classes.get('isWebGLRenderTarget');
    const mode=renderer==='auto'?(gl||migratedGraph?'webgl':'webgpu'):renderer;
    function substitute(cls:{node:any},expr:string) {
      const node=cls.node;
      if(node.type==='ClassExpression')replace(node,expr);
      else if(node.id)replace(node,'const '+node.id.name+'='+expr+';');
      else throw Error('Expected a named class declaration');
    }
    function wrap(cls:NonNullable<typeof gl>,call:string) {
      if(cls.node.type==='ClassExpression'){
        edits.push([cls.node.start,cls.node.start,call]);
        edits.push([cls.node.end,cls.node.end,')']);
      }else{
        const at=cls.node.end;
        edits.push([at,at,';'+cls.name+'='+call+cls.name+');']);
      }
    }
    // Pre-update-range Three builds (e.g. r170) lack hooks used by the
    // r187 WebGPU backend. Only touch a complete, structurally recognized
    // legacy core. In particular, allowOverride is required for depth-only
    // shadow passes, otherwise materials sample the attachment being drawn.
    const texture=classes.get('isTexture');
    const hasMethod=(cls:any,method:string)=>cls.node.body.body.some((m:any)=>m.key?.name===method);
    if(mode==='webgl'&&texture&&!hasMethod(texture,'clearUpdateRanges')&&
        classes.has('isMaterial')&&classes.has('isBufferAttribute')&&classes.has('isRenderTarget')){
      const init=(cls:NonNullable<typeof gl>,body:string)=>{
        const at=cls.ctor.body.end-1;
        edits.push([at,at,';'+body+';']);
      };
      for(const name of ['RenderTarget','BufferAttribute','Matrix4','WebGLCubeRenderTarget']){
        const cls=classes.get('is'+name);
        if(cls)substitute(cls,'globalThis.THREE.'+name.replace(/^WebGL/,''));
      }
      // Older builds opt in via generateMipmaps alone. r187 separately
      // checks mipmapsAutoUpdate before it populates the smaller levels.
      init(texture,'this.updateRanges=[];this.renderTarget=null;this.mipmapsAutoUpdate??=true');
      init(classes.get('isMaterial')!,'this.allowOverride??=true');
      const at=texture.node.body.end-1;
      edits.push([at,at,';clearUpdateRanges(){this.updateRanges.length=0}addUpdateRange(start,count){this.updateRanges.push({start,count})}']);
      for(const kind of ['Directional','Spot','Point']){
        const shadow=classes.get('is'+kind+'LightShadow');
        if(shadow){
          // GL light matrices bias depth from [-1,1] to [0,1]. The WebGPU
          // projection already did this. Apply the r187 depth convention.
          const base='globalThis.THREE.LightShadow.prototype';
          init(shadow,'this.mapType??=globalThis.THREE.UnsignedByteType'+
            (kind==='Directional'?';this._updateMatrix='+base+'._updateMatrix;this.updateMatrices='+base+'.updateMatrices':''));
        }
      }
      for(const kind of ['Mesh','Sprite','Line','Points']){
        const cls=classes.get('is'+kind);
        if(!cls||hasMethod(cls,'intersectsFrustum'))continue;
        const at=cls.node.body.end-1;
        const test=kind==='Sprite'?'intersectsSprite':'intersectsObject';
        edits.push([at,at,';intersectsFrustum(f){return f.'+test+'(this)}']);
      }
    }
    if(mode==='webgl')for(const at of reads)edits.push([at,at,'await ']);
    for(const env of environments){
      if(mode==='webgl')substitute(env,'globalThis.THREE.PMREMGenerator');
      else if(env.webgpu){
        const ctor=env.node.body.body.find((m:any)=>m.kind==='constructor')?.value;
        if(ctor){
          const at=ctor.body.end-1;
          edits.push([at,at,';globalThis.__threeRTEnvironment?.(this);']);
        }
      }
    }
    for(const [marker,cls] of classes){
      if(!marker.endsWith('NodeMaterial')&&marker!=='isPointLight'&&marker!=='isSpotLight')continue;
      wrap(cls,'globalThis.__threeRTShade('+JSON.stringify(marker)+',');
    }
    for(const marker of ['isRenderPipeline','isPassNode']){
      const cls=classes.get(marker);
      if(!cls)continue;
      const at=cls.ctor.body.end-1;
      edits.push([at,at,';globalThis.__threeRTGraph(this);']);
    }
    const geometry=classes.get('isBufferGeometry');
    if (geometry) planNormals(geometry.node, edits);
    const mesh=classes.get('isMesh');
    if(mesh){
      // Install a geometry accelerator on the guest's own Mesh, even when it
      // has a second copy of core and its own custom raycast implementation.
      wrap(mesh,'globalThis.__threeRTMesh(');
    }
    if(target){
      if(target.node.superClass?.type!=='Identifier')throw Error('No common RenderTarget class');
      substitute(target,target.node.superClass.name);
    }
    if(mode==='webgl'&&gl&&!gpu){
      plan.path='migrated';
      plan.referenceOffset=gl.ctor.body.end-1;
      substitute(gl,'globalThis.__threeRTCreateRenderer');
    }else if(mode==='webgpu'&&gpu&&!gl&&oldBackend&&backend){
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
    } else if(renderer!=='auto'||gl||gpu||oldBackend||backend)
      throw Error('Unsupported renderer graph '+JSON.stringify([...classes.keys()]));
    // The core classes in a migrated build can live in a sibling module.
    if(mode==='webgl')for(const [marker,cls] of classes){
      if(!marker.endsWith('Light')&&marker!=='isLightProbe')continue;
      const pos=cls.ctor.body.end-1;
      edits.push([pos,pos,';this._lightNode=globalThis.THREE.'+marker.slice(2)+'.prototype._lightNode;']);
    }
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
  const dependsOnRenderer=!plan.path&&(!!reads.length||!!environments.length||
    [...classes.keys()].some(marker=>marker.endsWith('Light')||marker==='isLightProbe'));
  return {plan,children,dependsOnRenderer};
}
