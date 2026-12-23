// Where a hybrid frame's script time goes on this device. Development builds only: boot.phases (USAGE.md).
// The hooks are the desktop profiler's (webgpu/sample/src/cpu.js); this only adds a clock per frame and a report.
import '../../webgpu/sample/src/cpu.js';

const host=globalThis as any, {gpu,sys}=host.__native;
const totals:Record<string,number>={};
let frames=0, inside=0;
const add=(name:string,ms:number)=>{totals[name]=(totals[name]??0)+ms;};
function wrap(target:any,name:string,label:string){
  const original=target?.[name];
  if(typeof original!=='function')return;
  target[name]=function(){
    if(label.startsWith('gpu.'))count(label);
    const start=sys.now();
    try{return original.apply(this,arguments);}finally{add(label,sys.now()-start);}
  };
}
// Each native entry point on its own.
for(const name of Object.keys(gpu))if(typeof gpu[name]==='function'&&name!=='profileHybrid'&&name!=='profileScene')wrap(gpu,name,'gpu.'+name);
// boot.shaders: write out the largest fragment shaders, in pieces the log can hold.
if(host.__boot?.shaders){
  const make=gpu.createShaderModule;let left=6;
  gpu.createShaderModule=function(code:string){
    if(left&&typeof code==='string'&&code.includes('@fragment')&&code.length>20000){
      left--;for(let i=0;i<code.length;i+=3000)console.log('WGSL '+left+' '+code.slice(i,i+3000).replaceAll('\n','\u23ce'));
    }
    return make.apply(this,arguments as any);
  };
}
// boot.wgsl: the source of a function from a large shader to another, to find out what one of its parts costs.
if(host.__boot?.wgsl){
  const make=gpu.createShaderModule,edit=(0,eval)(host.__boot.wgsl);
  gpu.createShaderModule=function(code:string,...rest:any[]){return make.call(this,typeof code==='string'&&code.length>20000?edit(code):code,...rest);};
}
const profile=gpu.profileHybrid;
gpu.profileHybrid=(pass:any)=>{
  profile(pass);
  // Inclusive times of the parts inside a phase.
  const later=()=>{
    if(!pass.draws)return setTimeout(later,0);
    wrap(pass.draws,'collect','> collect');wrap(pass.draws,'submit','> submit');wrap(pass.draws,'build','> build');
    wrap(pass.visible,'run','> visible');wrap(pass.hits,'upload','> upload');wrap(pass.deformations,'dispatch','> deform');
    wrap(pass.temporal?.motion?.rows,'upload','> motion');wrap(pass,'context','> context');wrap(pass,'trace','> trace');wrap(pass,'prepass','> prepass');
    wrap(pass.renderer._nodes,'updateForRender','> uniforms');wrap(pass.renderer._bindings,'updateForRender','> bindings');
    wrap(pass.renderer._objects,'get','> objects');wrap(pass.renderer._nodes,'needsRefresh','> refresh');
    wrap(pass.renderer.backend,'draw','> draw');wrap(pass.renderer.backend,'finishRender','> finish');wrap(pass.renderer,'compute','> compute');
  };
  later();
  refreshes(pass.renderer);
};
// Why Three refreshes a draw, and which uniform groups it uploads again.
const counts:Record<string,number>={};
const count=(key:string)=>{counts[key]=(counts[key]??0)+1;};
function refreshes(renderer:any){
  const nodes=renderer._nodes,original=nodes.needsRefresh;
  let current='';
  nodes.needsRefresh=function(o:any){
    const monitor=o.getMonitor(),data=monitor.renderObjects.get(o),scene=o.scene;
    const target=data&&data.outputTarget!==monitor.getOutputTarget(renderer),env=data&&data.environmentIntensity!==scene.environmentIntensity,
      turned=data&&!data.environmentRotation.equals(scene.environmentRotation),moved=data&&!data.worldMatrix.equals(o.object.matrixWorld),
      material=data?.materialVersion,disposed=data&&data.attributesDisposeVersion!==o._geometries.attributes.disposeVersion,sized=data?.outputTargetVersion,shape=data?.geometryVersion;
    const lights=JSON.stringify(data?.lights),environment=data?.environmentVersion,intensity=data?.environmentIntensity;
    const result=original.call(this,o),pass=(o.context.textures?.[0]?.name||'canvas')+(o.context.textures?.length??0);
    const why=!result?'none':monitor.hasNode?'node':monitor.hasAnimation?'skin':result===1?'shared':(target?'target ':'')+(env?'env ':'')+(turned?'rotation ':'')+(moved?'moved ':'')+(data&&data.materialVersion!==material?'material ':'')+(data&&data.outputTargetVersion!==sized?'size ':'')+(data&&data.geometryVersion!==shape?'geometry ':'')+(data&&JSON.stringify(data.lights)!==lights?'lights ':'')+(data&&data.environmentVersion!==environment?'envmap '+environment+'>'+data.environmentVersion:'')+(data&&data.environmentIntensity!==intensity?'intensity ':'')+(data?'':'first ')+(disposed?'disposed ':'')+'changed';
    current=result?pass+' '+(o.material.isNodeMaterial?'N':'')+why:'';
    count('R '+pass+' '+(o.material.isNodeMaterial?'N ':'')+why);
    return result;
  };
  const backend=renderer.backend,update=backend.updateBinding;
  backend.updateBinding=function(b:any){count('U '+current+' '+b.name+' '+b.byteLength);return update.apply(this,arguments as any);};
  const tex=backend.updateTexture;
  backend.updateTexture=function(t:any){count('T '+(t.name||t.constructor.name)+' '+t.image?.width+'x'+t.image?.height+' '+t.format+'/'+t.type);return tex.apply(this,arguments as any);};
}
const request=host.requestAnimationFrame;
host.requestAnimationFrame=(callback:any)=>request((time:number)=>{
  const start=sys.now();
  sys.beginCpuSample();
  try{return callback(time);}
  finally{
    inside+=sys.now()-start;
    const s=JSON.parse(sys.takeCpuSample());
    for(const [name,ms] of Object.entries<number>(s.phases))add(name,ms);
    add('native',s.nativeMs);add('calls',s.calls);add('draws',s.draws);
    if(++frames===90){
      const rows=Object.entries(totals).map(([k,v])=>[k,v/frames] as const).filter(r=>r[1]>.15).sort((a,b)=>b[1]-a[1]);
      console.log('phases frame '+(inside/frames).toFixed(1)+' | '+rows.map(([k,v])=>`${k} ${v.toFixed(1)}`).join(', '));
      console.log('refreshes '+Object.entries(counts).map(([k,v])=>[k,v/frames] as const).filter(r=>r[1]>.4).sort((a,b)=>b[1]-a[1]).slice(0,28).map(([k,v])=>`${k}: ${v.toFixed(1)}`).join(' | '));
      for(const k in counts)delete counts[k];
      frames=inside=0;
      for(const k in totals)delete totals[k];
    }
  }
});
