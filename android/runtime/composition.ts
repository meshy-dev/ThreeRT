import {renderPolicy} from './policy.ts';
import {budgetPipeline,extractPassExposure,fullPipelineBudget,retireImperativeBudget,usesPass} from './budget.ts';

// High-tier devices retain the publisher's full RenderPipeline post-processing,
// shadows, IBL and materials with lossless culling and auxiliary pass pacing.
// Mobile/rapid presets on entry devices omit velocity/normal MRT and post-fx.
export function composition(boot:any, report:(m:any)=>void) {
  const high=['high','ultra'].includes(boot?.preset);
  const policy=renderPolicy(boot);
  const isDirect=()=>!high&&!!policy.directColor;
  const adaptive=boot?.adaptive&&boot.tune!=='stock'&&boot.tune!=='bridge';
  if(!high&&!['mobile','rapid'].includes(boot?.preset)||!isDirect()&&!adaptive)return ()=>{};
  const passes=new Set<any>();
  const pending=new Set<any>();
  const log=(data:object)=>{if(boot.diagnostic)report({type:'diagnostic',composition:data});};
  function resolveColorPass(outputNode:any){
    if(!outputNode)return null;
    let found:any=null;
    for(const p of passes){
      if(!p?.isPassNode||p.scope!=='color'||!p.scene?.isScene)continue;
      if(usesPass(outputNode,p)){
        if(found&&found!==p)return null;
        found=p;
      }
    }
    return found;
  }
  return (node:any)=>{
    if(node.isPassNode){
      passes.add(node);pending.add(node);
      if(!high&&node.scope==='color'&&typeof node.compileAsync==='function'){
        const compilePass=node.compileAsync;
        node.compileAsync=function(...args:any[]){
          if(isDirect())return Promise.resolve();
          return compilePass.apply(this,args);
        };
      }
      const dispose=node.dispose;
      if(dispose)node.dispose=function(){passes.delete(this);pending.delete(this);return dispose.call(this);};
      log({passes:passes.size});
    }
    if(node.isRenderPipeline){
      // A title can prepare separate menu and gameplay pipelines up front, or
      // construct RenderPipeline before creating its color PassNode.
      let linked=pending.size===1?pending.values().next().value:null;
      if(linked&&(!linked.isPassNode||linked.scope!=='color'||!linked.scene?.isScene))linked=null;
      pending.clear();
      if(high){
        if(linked&&node.renderer){
          retireImperativeBudget(node.renderer);
          fullPipelineBudget(node,linked,boot,log,()=>passes.size===1&&passes.has(linked));
        }
        return;
      }
      if(!isDirect()){
        if(linked&&node.renderer){
          retireImperativeBudget(node.renderer);
          budgetPipeline(node,linked,boot,log,()=>passes.size===1&&passes.has(linked));
        }
        return;
      }
      // Direct inline-tonemap bypasses RenderPipeline into renderer.render(scene, camera);
      // keep installImperativeBudget active on that renderer so DrawLimits, object omission,
      // reduced lighting and fast-math display materials still govern the direct pass.
      const render=node.render;
      let prior='';
      node.render=function(){
        if(!linked||!passes.has(linked))linked=resolveColorPass(this.outputNode);
        const pass=linked&&passes.has(linked)?linked:null;
        const use=isDirect()&&pass?.scene?.isScene&&pass?.camera?.isCamera&&!this.renderer.xr?.isPresenting;
        const label=use?'scene':'pipeline';
        if(label!==prior){prior=label;log({mode:label,passes:passes.size});}
        if(!use)return render.call(this);
        const r=this.renderer;
        const prevExp=r.toneMappingExposure,prevTone=r.toneMapping;
        const passExp=this.outputColorTransform===false?extractPassExposure(this.outputNode,pass):null;
        const pipeScale=passExp?passExp.scale:1;
        const declScale=typeof policy.exposure==='number'&&Number.isFinite(policy.exposure)&&policy.exposure>0?policy.exposure:1;
        r.toneMappingExposure=prevExp*pipeScale*declScale;
        if(prevTone===0&&passExp?.toneMapping)r.toneMapping=passExp.toneMapping;
        (r as any).__trtPipelineExp=passExp?pipeScale:undefined;
        try{
          return r.render(pass.scene,pass.camera);
        }finally{
          r.toneMappingExposure=prevExp;
          r.toneMapping=prevTone;
          (r as any).__trtPipelineExp=undefined;
        }
      };
    }
  };
}
