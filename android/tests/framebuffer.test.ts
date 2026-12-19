import assert from 'node:assert/strict';
import test from 'node:test';
import {framebufferAccess} from '../runtime/framebuffer.ts';

function fixture(){
  const renderer:any={domElement:{}};
  const from={isRenderTarget:true,width:8,height:4,samples:0,depthBuffer:true};
  const to={...from};
  const depth={width:8,height:4,depthOrArrayLayers:1,sampleCount:1,format:'depth24plus'};
  const output={...depth};
  const calls:unknown[]=[];
  renderer._textures={
    updateRenderTarget:(target:any)=>calls.push(target),
    get:(t:any)=>({depthTexture:t===from?depth:output}),
  };
  renderer.backend={get:(texture:any)=>({texture}),copyTextureToTexture:(a:any,b:any)=>calls.push([a,b])};
  framebufferAccess(renderer,{alpha:true,antialias:true});
  const gl=renderer.getContext();
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER,renderer.properties.get(from).__webglFramebuffer);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,renderer.properties.get(to).__webglFramebuffer);
  const copy=(mask=gl.DEPTH_BUFFER_BIT,w=8)=>gl.blitFramebuffer(0,0,w,4,0,0,w,4,mask,gl.NEAREST);
  return {renderer,gl,copy,from,to,depth,output,calls};
}

test('querying renderer attributes and copying depth does not create a GL context',()=>{
  const {renderer,gl,copy,from,to,depth,output,calls}=fixture();
  assert.equal(gl.canvas,renderer.domElement);
  assert.equal(gl.getContextAttributes().alpha,true);
  assert.equal(renderer.extensions.has('unknown'),false);
  assert.equal(gl.drawArrays,undefined);
  assert.equal(renderer.properties.get(from),renderer.properties.get(from));
  assert.throws(()=>renderer.properties.get({}),/render target/);
  assert.throws(()=>gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,{}),/Unknown/);
  copy();
  assert.deepEqual(calls,[to,[depth,output]]);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER,null);
  assert.throws(()=>copy(),/blit/);
});

test('incomplete, multisampled, partial and incompatible blits never submit a copy',()=>{
  const {gl,copy,to,depth,output,calls}=fixture();
  assert.throws(()=>copy(0x4000),/blit/);
  assert.throws(()=>copy(gl.DEPTH_BUFFER_BIT,7),/blit/);
  to.samples=4;
  assert.throws(()=>copy(),/blit/);
  to.samples=0;
  depth.format=output.format='';
  assert.throws(()=>copy(),/attachments/);
  depth.format=output.format='depth24plus-stencil8';
  assert.throws(()=>copy(),/attachments/);
  output.width=4;
  assert.throws(()=>copy(gl.DEPTH_BUFFER_BIT|gl.STENCIL_BUFFER_BIT),/attachments/);
  assert.ok(calls.every(c=>c===to));
  output.width=8;
  copy(gl.DEPTH_BUFFER_BIT|gl.STENCIL_BUFFER_BIT);
  assert.deepEqual(calls.at(-1),[depth,output]);
});

test('fence polls track queue completion without accepting blocking waits or stale handles',async()=>{
  const {renderer,gl}=fixture();
  assert.equal(renderer.extensions.has('EXT_color_buffer_float'),true);
  const fence=()=>gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
  assert.equal(fence(),null);
  let resolve!:()=>void;
  renderer.backend.device={queue:{onSubmittedWorkDone:()=>new Promise<void>(ok=>{resolve=ok;})}};
  const one=fence();
  assert.equal(gl.clientWaitSync(one,0,0),gl.TIMEOUT_EXPIRED);
  assert.equal(gl.clientWaitSync(one,0,10),gl.WAIT_FAILED);
  resolve();
  await Promise.resolve();
  assert.equal(gl.clientWaitSync(one,0,0),gl.ALREADY_SIGNALED);
  const two=fence();
  gl.deleteSync(two);
  resolve();
  await Promise.resolve();
  assert.equal(gl.clientWaitSync(two,0,0),gl.WAIT_FAILED);
  renderer.backend.device.queue.onSubmittedWorkDone=()=>Promise.reject(Error('device lost'));
  const three=fence();
  await Promise.resolve();
  assert.equal(gl.clientWaitSync(three,0,0),gl.WAIT_FAILED);
});
