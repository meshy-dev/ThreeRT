import * as T from 'three/webgpu';
import {arena} from './arena.js';

// The runtime passes a single predicted snapshot for both eyes. World units are metres.
const renderer = new T.WebGPURenderer({canvas: globalThis.__threertGpuCanvas, antialias:false});
const game = arena(T);
// A Color background forces a full attachment clear per render even with
// autoClear disabled, which erases the other eye on the second pass.
game.scene.background=null;
const W = innerWidth/2, H = innerHeight;
renderer.setSize(2*W,H,false);
renderer.autoClear = false;
const cameras = [new T.PerspectiveCamera(),new T.PerspectiveCamera()];
const head = new T.Vector3(), aim = new T.Vector3(), delta = new T.Vector3();
const rays = [0x58fff1,0xffbd65].map(color=>{
  const ray = new T.Mesh(new T.BoxGeometry(.004,.004,9), new T.MeshBasicMaterial({color,transparent:true,opacity:.5,depthWrite:false}));
  game.scene.add(ray);
  return {ray,p:new T.Vector3(),d:new T.Vector3(),next:0};
});
const ring = new T.Mesh(new T.RingGeometry(.009,.013,24),new T.MeshBasicMaterial({color:0x58fff1}));
game.scene.add(ring);
let armed=true, locked=null, since=0, restart=0, ready=false;

function cameraFor(cam, view) {
  cam.position.fromArray(view);
  cam.quaternion.fromArray(view,3);
  cam.updateMatrixWorld(true);
  cam.near=.025; cam.far=160;
  const [left,right,up,down]=view.slice(7).map(a=>Math.tan(a)*cam.near);
  cam.coordinateSystem=T.WebGPUCoordinateSystem;
  cam.projectionMatrix.makePerspective(left,right,up,down,cam.near,cam.far,cam.coordinateSystem);
  cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
}
const sound = id => globalThis.__orbitSound?.(id);
let lastShields=5, charging=false;
function shoot(p,d,side){
  sound(side);
  if(game.fire(p,d,side===7?0:side))sound(2);
}
function input(t, hands, pressed) {
  for (let i=0;i<2;i++) {
    const r=rays[i], h=hands[i];
    r.ray.visible=!!h;
    if(!h) continue;
    r.p.fromArray(h);
    r.d.fromArray(h,3).normalize();
    r.ray.position.copy(r.p).addScaledVector(r.d,4.5);
    r.ray.quaternion.setFromUnitVectors(delta.set(0,0,-1),r.d);
    if((pressed?.[i] ?? h[6]) && t>=r.next){shoot(r.p,r.d,i);r.next=t+145}
  }
  if(hands.every(Boolean)){
    const d=rays[0].p.distanceTo(rays[1].p);
    if(d>.33)armed=true;
    if(d<.19 && armed && game.pulse()){armed=false;charging=true;sound(3)}
  }
  ring.visible=!hands.some(Boolean);
  if(!ring.visible){locked=null;return}
  // Head-directed fallback also works on runtimes without hand tracking.
  head.copy(cameras[0].position).lerp(cameras[1].position,.5);
  cameras[0].getWorldDirection(aim);
  ring.position.copy(head).addScaledVector(aim,1.2);
  ring.quaternion.copy(cameras[0].quaternion);
  let best=null, dist=18;
  for(const d of game.pool)if(d.g.visible){
    delta.copy(d.g.position).sub(head);
    const z=delta.dot(aim);
    if(z>0 && z<dist && delta.lengthSq()-z*z<(.36+z*.017)**2){best=d;dist=z}
  }
  if(locked!==best){locked=best;since=t}
  if(best && t-since>=300){shoot(head,aim,7);locked=null}
}
globalThis.__threertXRFrame = (t,views,hands,focused=true,_joints,pressed)=>{
  if(!ready)return false;
  cameras.forEach((c,i)=>cameraFor(c,views[i]));
  if (!focused) {
    locked=null;
    ring.visible=false;
    for (const {ray} of rays) ray.visible=false;
  } else {
    const state=game.step(t);
    if(state.lives<lastShields)sound(state.playing?4:6);
    lastShields=state.lives;
    if(charging && state.cool===0 && state.playing){charging=false;sound(5)}
    if(!state.playing){
      charging=false;
      if(!restart)restart=t+3200;
      if(t>=restart){game.reset();lastShields=5;restart=0}
    }else input(t,hands,pressed);
  }
  renderer.setScissorTest(false);
  renderer.setViewport(0,0,W*2,H);
  renderer.clear();
  renderer.setScissorTest(true);
  cameras.forEach((c,i)=>{
    renderer.setViewport(i*W,0,W,H);
    renderer.setScissor(i*W,0,W,H);
    renderer.render(game.scene,c);
  });
  return true;
};
renderer.init().then(()=>{
  renderer.setClearColor(0x060819);
  game.reset();ready=true;
  console.log('WebGPU ready');
}).catch(e=>{globalThis.__threertXRError=String(e);console.error(String(e))});
