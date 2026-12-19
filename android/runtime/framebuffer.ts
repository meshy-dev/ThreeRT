// WebGL postprocessing code sometimes snapshots a scene's depth before
// ping-pong passes overwrite it. Translate the equal-size depth blit to
// a GPU copy. Expose no GL drawing API and never manufacture a GL context.
export function framebufferAccess(renderer:any,options:any={}) {
  const {domElement:canvas}=renderer;
  const attributes=()=>({
    alpha:!!options.alpha,antialias:!!options.antialias,depth:options.depth!==false,
    stencil:!!options.stencil,premultipliedAlpha:options.premultipliedAlpha!==false,
    preserveDrawingBuffer:!!options.preserveDrawingBuffer
  });
  const READ_FRAMEBUFFER=0x8ca8,DRAW_FRAMEBUFFER=0x8ca9,DEPTH_BUFFER_BIT=0x100,STENCIL_BUFFER_BIT=0x400,NEAREST=0x2600;
  const buffers=new WeakMap<object,{__webglFramebuffer:object}>();
  let read:any,draw:any;
  // The WebGPU renderer submits at the end of each render. Some pages
  // poll a GL fence before hiding their loading screen. This is deliberately
  // non-blocking: waiting synchronously would also stop promise callbacks.
  const SYNC_GPU_COMMANDS_COMPLETE=0x9117,ALREADY_SIGNALED=0x911a,TIMEOUT_EXPIRED=0x911b,WAIT_FAILED=0x911d;
  const fences=new WeakMap<object,number>();
  const queries=Object.freeze({
    SYNC_GPU_COMMANDS_COMPLETE,ALREADY_SIGNALED,TIMEOUT_EXPIRED,WAIT_FAILED,
    fenceSync(condition:number,flags:number){
      const queue=renderer.backend?.device?.queue;
      if(condition!==SYNC_GPU_COMMANDS_COMPLETE||flags!==0||!queue?.onSubmittedWorkDone)return null;
      const fence=Object.freeze({});
      fences.set(fence,TIMEOUT_EXPIRED);
      const mark=(status:number)=>{ if(fences.has(fence))fences.set(fence,status); };
      queue.onSubmittedWorkDone().then(()=>mark(ALREADY_SIGNALED),()=>mark(WAIT_FAILED));
      return fence;
    },
    flush(){}, // No pending GL command buffer.
    clientWaitSync(fence:object,flags:number,timeout:number){
      return flags===0&&timeout===0 ? fences.get(fence)??WAIT_FAILED : WAIT_FAILED;
    },
    deleteSync(fence:object){fences.delete(fence);},
    canvas,getContextAttributes:attributes,getExtension:()=>null,
    READ_FRAMEBUFFER,DRAW_FRAMEBUFFER,DEPTH_BUFFER_BIT,STENCIL_BUFFER_BIT,NEAREST,
    bindFramebuffer(binding:number,target:any){
      if(target!==null&&!buffers.has(target))throw new Error('Unknown framebuffer');
      if(binding===READ_FRAMEBUFFER)read=target;
      else if(binding===DRAW_FRAMEBUFFER)draw=target;
      else throw new Error('Unsupported framebuffer binding');
    },
    blitFramebuffer(x:number,y:number,w:number,h:number,dx:number,dy:number,dw:number,dh:number,mask:number,filter:number){
      if(!read||!draw||read===draw||x!==0||y!==0||dx!==0||dy!==0||w!==dw||h!==dh||
         w!==read.width||h!==read.height||w!==draw.width||h!==draw.height||
         (mask!==DEPTH_BUFFER_BIT&&mask!==(DEPTH_BUFFER_BIT|STENCIL_BUFFER_BIT))||filter!==NEAREST||
         !read.depthBuffer||!draw.depthBuffer||read.samples>1||draw.samples>1)
        throw new Error('Expected a full single-sample depth blit');
      const textures=renderer._textures;
      textures.updateRenderTarget(draw);
      const from=textures.get(read).depthTexture,to=textures.get(draw).depthTexture;
      // WebGPU copies *all* aspects of a combined depth/stencil texture.
      // Never change stencil implicitly or copy a stale attachment after a resize.
      const source=from&&renderer.backend.get(from)?.texture;
      const target=to&&renderer.backend.get(to)?.texture;
      const complete=(t:any)=>t?.width===w&&t.height===h&&t.depthOrArrayLayers===1&&t.sampleCount===1;
      if(!source||!target||source===target||!complete(source)||!complete(target)||
         !source.format?.startsWith('depth')||source.format!==target.format||
         source.format.includes('stencil')&&!(mask&STENCIL_BUFFER_BIT))
        throw new Error('Incompatible depth attachments');
      renderer.backend.copyTextureToTexture(from,to);
    }
  });
  renderer.properties={get(target:any){
    if(!target?.isRenderTarget)throw new Error('Only render target properties are available');
    let ref=buffers.get(target);
    if(!ref)buffers.set(target,ref=Object.freeze({__webglFramebuffer:target}));
    return ref;
  }};
  renderer.getContext=()=>queries;
  renderer.getContextAttributes=attributes;
  // WebGPU guarantees the half-float color attachment used by Three's
  // off-screen HDR targets. Keep extension queries capability-based.
  renderer.extensions={has:(name:string)=>name==='EXT_color_buffer_float',get:()=>null};
}
