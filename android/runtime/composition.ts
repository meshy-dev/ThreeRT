import {renderPolicy} from './policy.ts';
import {budgetPipeline,fullPipelineBudget,retireImperativeBudget} from './budget.ts';

// High-tier devices retain the publisher's full RenderPipeline post-processing,
// shadows, IBL and materials with lossless culling and auxiliary pass pacing.
// Mobile/rapid presets on entry devices omit velocity/normal MRT and post-fx.
export function composition(boot:any, report:(m:any)=>void) {
  const high=['high','ultra'].includes(boot?.preset);
  const direct=!high&&renderPolicy(boot).directColor;
  const adaptive=boot?.adaptive&&boot.tune!=='stock'&&boot.tune!=='bridge';
  if(!high&&!['mobile','rapid'].includes(boot?.preset)||!direct&&!adaptive)return ()=>{};
  const passes=new Set<any>();
  const pending=new Set<any>();
  const log=(data:object)=>{if(boot.diagnostic)report({type:'diagnostic',composition:data});};
  return (node:any)=>{
    if(node.isPassNode&&(!direct||node.scope==='color'&&node.scene?.isScene)){
      passes.add(node);pending.add(node);
      const dispose=node.dispose;
      if(dispose)node.dispose=function(){passes.delete(this);pending.delete(this);return dispose.call(this);};
      log({passes:passes.size});
    }
    if(node.isRenderPipeline){
      // A title can prepare separate menu and gameplay pipelines up front.
      // Each verified pipeline is constructed immediately after its own single
      // color pass. Keep this association even if the active view changes.
      const linked=pending.size===1?pending.values().next().value:null;
      pending.clear();
      if(linked&&node.renderer)retireImperativeBudget(node.renderer);
      if(high){
        if(linked)fullPipelineBudget(node,linked,boot,log,()=>passes.size===1&&passes.has(linked));
        return;
      }
      if(!direct){
        if(linked)budgetPipeline(node,linked,boot,log,()=>passes.size===1&&passes.has(linked));
        return;
      }
      const render=node.render;
      let prior='';
      node.render=function(){
        const pass=passes.has(linked)?linked:null;
        const use=pass?.scene?.isScene&&pass?.camera?.isCamera&&!this.renderer.xr?.isPresenting;
        const label=use?'scene':'pipeline';
        if(label!==prior){prior=label;log({mode:label,passes:passes.size});}
        if(!use)return render.call(this);
        return this.renderer.render(pass.scene,pass.camera);
      };
    }
  };
}
