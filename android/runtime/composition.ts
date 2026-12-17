import {colorPlan,withColorOutput} from './attachments.ts';
import {displayExposure,renderPolicy} from './policy.ts';
import {budgetPipeline,extractPassExposure,fullPipelineBudget,renderInline,retireImperativeBudget} from './budget.ts';

// Preserve full composition unless the current level opts into inline
// tonemapping. The device tier determines the starting level only.
export function composition(boot:any, report:(m:any)=>void) {
  const high=['high','ultra'].includes(boot?.preset);
  const policy=renderPolicy(boot);
  const isDirect=()=>!!policy.directColor;
  const supportsInline=policy.levels?.some(level=>level.post==='inline-tonemap') ?? isDirect();
  const adaptive=boot?.adaptive&&boot.tune!=='stock'&&boot.tune!=='bridge';
  if(!high&&!['mobile','rapid'].includes(boot?.preset)||!isDirect()&&!adaptive)return ()=>{};
  const passes=new Set<any>();
  const pending=new Set<any>();
  let revision=0;
  // An Fn closure can reference a color pass without exposing its children
  // until the graph is built. Observe the publisher's first full render,
  // never infer a view from construction order or a count of scene meshes.
  let observing:{renderer:any;views:Set<any>}|undefined;
  const log=(data:object)=>{if(boot.diagnostic)report({type:'diagnostic',composition:data});};
  // Undefined is an opaque graph. Null means we found a reason to preserve
  // the full pipeline, even when only one pass happened to update this frame.
  function resolveColorPass(outputNode:any){
    if(!outputNode)return null;
    let found:any;
    const stack=[outputNode],seen=new Set();
    while(stack.length){
      const n=stack.pop();
      if(!n||seen.has(n))continue;
      if(seen.size>=2048)return null;
      seen.add(n);
      const p=n.isPassNode?n:n.passNode;
      // PassTextureNode also wraps full-screen effects such as TRAANode.
      // Their inputs still need traversal, but they are not camera views.
      if(p?.isPassNode){
        if((found&&p!==found)||!passes.has(p)||p.scope!=='color'||!p.scene?.isScene)return null;
        found=p;
      }
      if(n.isNode&&typeof n.getChildren==='function')for(const c of n.getChildren())stack.push(c);
    }
    return found;
  }
  return (node:any)=>{
    if(node.isPassNode){
      passes.add(node);pending.add(node);revision++;
      if(supportsInline&&typeof node.updateBefore==='function'){
        const update=node.updateBefore;
        Object.defineProperty(node,'updateBefore',{configurable:true,writable:true,value:function(frame:any){
          if(observing&&frame?.renderer===observing.renderer)observing.views.add(this);
          return update.call(this,frame);
        }});
      }
      if(supportsInline&&node.scope==='color'&&typeof node.compileAsync==='function'){
        const compilePass=node.compileAsync;
        node.compileAsync=function(...args:any[]){
          if(isDirect())return Promise.resolve();
          return compilePass.apply(this,args);
        };
      }
      const dispose=node.dispose;
      if(dispose)node.dispose=function(){passes.delete(this);pending.delete(this);revision++;return dispose.call(this);};
      log({passes:passes.size});
    }
    if(node.isRenderPipeline){
      // A title can prepare separate menu and gameplay pipelines up front, or
      // construct RenderPipeline before creating its color PassNode.
      let linked=pending.size===1?pending.values().next().value:null;
      if(linked&&(!linked.isPassNode||linked.scope!=='color'||!linked.scene?.isScene))linked=null;
      pending.clear();
      if(linked&&node.renderer&&(!isDirect()||adaptive&&policy.levels?.some(level=>level.post!=='inline-tonemap'))){
        const pass=linked;
        retireImperativeBudget(node.renderer);
        const budget=high||policy.levels?fullPipelineBudget:budgetPipeline;
        // CubeCamera.update() can run *before* the guest calls pipeline.render().
        // Keep the same probe owner across full/inline transitions.
        budget(node,pass,boot,log,()=>passes.size===1&&passes.has(pass));
      }
      if(!supportsInline)return;
      // Direct inline-tonemap bypasses RenderPipeline into renderer.render(scene, camera);
      // keep installImperativeBudget active on that renderer so DrawLimits, object omission,
      // reduced lighting and fast-math display materials still govern the direct pass.
      const render=node.render;
      let prior='';
      let resolved:any,seen=-1,observed=false;
      node.render=function(){
        if(this.outputNode!==resolved||revision!==seen||observed&&this.needsUpdate){
          resolved=this.outputNode;
          observed=false;
          seen=revision;
          linked=resolveColorPass(resolved);
        }
        const pass=linked&&passes.has(linked)?linked:null;
        const use=isDirect()&&pass?.scope==='color'&&pass?.scene?.isScene&&pass?.camera?.isCamera&&!pass.camera.isArrayCamera&&
          pass.opaque!==false&&pass.transparent!==false&&!pass.contextNode&&this.renderer.autoClear!==false&&
          !pass.scene.overrideMaterial&&!pass.overrideMaterial&&!pass._scissor&&!pass._viewport&&!pass._layers&&
          !this.renderer.xr?.isPresenting&&!this.renderer.getOutputRenderTarget?.()&&!this.renderer.getRenderTarget?.();
        const plan=use?colorPlan(pass,this.renderer):'pipeline';
        const label=plan==='pipeline'?'pipeline':'scene';
        if(label!==prior){prior=label;log({mode:label,passes:passes.size});}
        if(plan==='pipeline'){
          if(linked!==undefined||!resolved?.isNode||!passes.size)return render.call(this);
          const previous=observing,views=new Set<any>();
          observing={renderer:this.renderer,views};
          try{
            const result=render.call(this);
            if(views.size===1&&this.outputNode===resolved&&seen===revision){
              const candidate=views.values().next().value;
              if(passes.has(candidate)&&candidate.scope==='color'){
                linked=candidate;
                observed=true;
              }
            }
            return result;
          }finally{observing=previous;}
        }
        const r=this.renderer;
        const prevExp=r.toneMappingExposure,prevTone=r.toneMapping;
        const passExp=this.outputColorTransform===false?extractPassExposure(this.outputNode,pass):null;
        const pipeScale=passExp?passExp.scale:1;
        r.toneMappingExposure=prevExp*pipeScale*displayExposure(policy);
        if(prevTone===0&&passExp?.toneMapping)r.toneMapping=passExp.toneMapping;
        (r as any).__trtPipelineGrade=passExp?.grade??undefined;
        try{
          return withColorOutput(r,plan,()=>renderInline(r,pass.scene,pass.camera,!!passExp));
        }finally{
          r.toneMappingExposure=prevExp;
          r.toneMapping=prevTone;
          (r as any).__trtPipelineGrade=undefined;
        }
      };
    }
  };
}
