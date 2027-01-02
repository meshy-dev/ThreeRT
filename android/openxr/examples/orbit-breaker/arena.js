// All distances are metres. The origin is the player's initial eye position.
import {horizon} from './horizon.js';
import * as nodes from 'three/tsl';
export function arena(T){
 const V=(...p)=>new T.Vector3(...p), scene=new T.Scene(), camera=new T.PerspectiveCamera(70,1,.025,160);
 scene.background=new T.Color(0x060819);
 const ice=0x58fff1, hot=0xff5962, gold=0xffbd65, violet=0x8871ff;
 function group(parent=scene){let g=new T.Group(); parent.add(g);return g}
 function mesh(parent,geo,color,x=0,y=0,z=0,lit=false){
  let m=new T.Mesh(geo,lit?new T.MeshStandardMaterial({color,metalness:.35,roughness:.42,flatShading:true}):new T.MeshBasicMaterial({color}));
  parent.add(m);m.position.set(x,y,z);return m
 }
 const box=new T.BoxGeometry(),gem=new T.IcosahedronGeometry(1,0);
 function ring(g,r,w,c){return mesh(g,new T.TorusGeometry(r,w,5,56),c)}
 const light=new T.DirectionalLight(0xffdfaf,3);light.position.set(-4,6,2);scene.add(light,new T.HemisphereLight(0xb7dfff,0x7140ee,1.6));
 let seed=39;function rand(){seed=(1664525*seed+1013904223)>>>0;return seed/4294967296}
 function scatter(n,geo,color,place){
  const cloud=new T.InstancedMesh(geo,new T.MeshBasicMaterial({color}),n),o=new T.Object3D();
  for(let i=0;i<n;i++){place(o,i);o.updateMatrix();cloud.setMatrixAt(i,o.matrix)}
  scene.add(cloud);return cloud
 }
 scatter(1900,gem,0xb9daff,o=>{o.position.set(rand()-.5,rand()-.5,rand()-.5).normalize().multiplyScalar(72);o.scale.setScalar(.014+.06*rand())});
 const planet=group();planet.position.set(11,7,-32);planet.rotation.z=.34;


 const belts=group(planet);belts.rotation.x=1.32;
 // Dust bands share the tilted orbital plane with the rocks.
 const dust=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,side:T.DoubleSide});
 const radius=nodes.positionLocal.xy.length();
 const density=nodes.sin(radius.mul(44)).mul(.15).add(nodes.sin(radius.mul(12)).mul(.18)).add(.48);
 const gap=radius.sub(11.8).abs().smoothstep(.12,.24);
 const shade=nodes.positionLocal.x.smoothstep(-3,5);
 dust.colorNode=nodes.mix(nodes.color(0xffcf93),nodes.color(0x534565),shade);
 dust.opacityNode=density.mul(gap).mul(radius.smoothstep(8.6,9.3)).mul(nodes.float(1).sub(radius.smoothstep(12.7,14)));
 belts.add(new T.Mesh(new T.RingGeometry(8.6,14,128),dust));
 const {updateSky,alloy,portal}=horizon(T,nodes,scene,planet,belts);
 const moon=mesh(scene,new T.IcosahedronGeometry(3,2),0x3771b9,-17,6,-24,true);
 const dock=group();dock.position.y=-1.38;dock.rotation.x=Math.PI/2;
 const deck=new T.Mesh(new T.CircleGeometry(2.15,64),alloy);
 deck.rotation.x=Math.PI;dock.add(deck);
 for(let i=0;i<8;i++)ring(dock,1+i*.25,i===4?.026:.007,i===4?ice:0x4858ad);
 scatter(96,box,0x739aff,(o,i)=>{let a=i*Math.PI/48;o.position.set(1.84*Math.sin(a),-1.36,1.84*Math.cos(a));o.rotation.y=a;o.scale.set(.018,.012,i%4?.09:.24)});
 scatter(360,box,0x28315a,(o,i)=>{let a=i*.72,r=9+rand()*18,h=rand()*6;o.position.set(Math.sin(a)*r,-7-h/2+rand()*4,Math.cos(a)*r);o.scale.set(.2+rand(),h+1,.6);o.rotation.y=a});
 const gate=group();gate.position.set(0,0,-13);portal(gate);
 for(let i=0;i<3;i++)ring(gate,3.6+i*.23,.023,i===1?ice:violet);
 for(let i=0;i<12;i++){const a=i*Math.PI/6,m=mesh(gate,box,i%3?0x4858ad:ice,3.85*Math.sin(a),3.85*Math.cos(a));m.scale.set(.12,.6,.35);m.rotation.z=-a}
 const panel=group();panel.position.set(0,-.54,-1.32);panel.rotation.x=-.33;
 function digit(x){
  const seg=[[0,2,1],[1,1,0],[1,-1,0],[0,-2,1],[-1,-1,0],[-1,1,0],[0,0,1]].map(([a,b,h])=>{
   let m=mesh(panel,box,ice,x+a*.014,b*.014);m.scale.set(h?.024:.004,h?.004:.024,.004);return m
  });return n=>seg.forEach((m,i)=>m.visible=!!([63,6,91,79,102,109,125,7,127,111][n]&(1<<i)))
 }
 const digits=[-.18,-.135,-.09].map(digit),hp=[],charge=mesh(panel,box,gold,0,-.054);
 for(let i=0;i<5;i++){let m=mesh(panel,box,hot,.04+i*.033);m.scale.set(.022,.043,.009);hp.push(m)}
 const beams=[ice,gold].map(c=>mesh(scene,box,c));beams.forEach(m=>m.visible=false);
 let pool=[],time=0,last,spawn=0,score=0,lives=5,playing=false,cool=0,elapsed=0,deadAt=-5;
 const pulseRing=ring(scene,1,.013,ice);pulseRing.visible=false;
 for(let i=0;i<12;i++){
  let g=group(),core=mesh(g,gem,hot);core.scale.setScalar(.16);
  let cage=ring(g,.25,.019,gold);
  for(let j=0;j<3;j++){let p=group(g);p.rotation.z=j*2.094;let wing=mesh(p,box,0x784566,0,.247,0,true);wing.material=alloy;wing.scale.set(.27,.13,.19);mesh(p,box,hot,0,.32,0).scale.set(.16,.023,.08)}
  g.visible=false;pool.push({g,cage,core});
 }
 const debris=Array.from({length:64},(_,i)=>{let m=mesh(scene,gem,i%2?gold:hot);m.visible=false;return m});let cursor=0;
 function burst(d,hit){
  d.g.visible=false;if(hit)score++;else if(--lives<=0){playing=false;deadAt=time}
  for(let i=0;i<12;i++){let p=debris[cursor++%64];p.position.copy(d.g.position);p.visible=true;p.userData={v:V(rand()-.5,rand()-.5,rand()-.5).multiplyScalar(4),life:.42}}
 }
 function reset(){pool.forEach(d=>d.g.visible=false);score=elapsed=cool=0;spawn=0;lives=5;playing=true}
 function fire(origin,dir,which){
  if(!playing){if(time-deadAt>.7)reset();return false}
  let hit,dist=18;
  for(let d of pool)if(d.g.visible){
   let delta=d.g.position.clone().sub(origin),t=delta.dot(dir);
   if(t>0&&t<dist&&delta.lengthSq()-t*t<(.36+t*.017)**2){hit=d;dist=t}
  }
  let b=beams[which];b.position.copy(origin).addScaledVector(dir,dist/2);b.scale.set(.014,.014,dist);b.quaternion.setFromUnitVectors(V(0,0,1),dir);b.visible=true;b.userData.end=time+.068;
  if(hit)burst(hit,true);return !!hit
 }
 function pulse(){
  if(cool>0||!playing)return false;
  cool=7;for(let d of pool)if(d.g.visible)burst(d,true);return true
 }
 function step(ms){
  let dt=last==null?0:Math.max(0,Math.min(.06,(ms-last)/1000));last=ms;time+=dt;
  updateSky(time,cool);
  gate.rotation.z=time*.12;moon.rotation.y=time*.08;
  cool=Math.max(0,cool-dt);charge.scale.set(.4*(1-cool/7),.004,.005);
  pulseRing.visible=cool>6.45;pulseRing.position.z=-.8-(7-cool)*18;pulseRing.scale.setScalar(.24+(7-cool)*13);
  beams.forEach(m=>{if(m.userData.end<time)m.visible=false});
  for(let p of debris)if(p.visible){let u=p.userData;u.life-=dt;p.visible=u.life>0;p.scale.setScalar(Math.max(0,u.life*.16));p.position.addScaledVector(u.v,dt)}
  if(playing){
   elapsed+=dt;spawn-=dt;
   if(spawn<=0){
    let d=pool.find(x=>!x.g.visible);
    if(d){d.g.visible=true;d.start=V((rand()-.5)*10,(rand()-.5)*4.4,-10);d.age=0;d.duration=Math.max(2.6,6-elapsed*.047);d.phase=rand()*6.28}
    spawn=Math.max(.48,1.52-elapsed*.019)
   }
   for(let d of pool)if(d.g.visible){
    let u=(d.age+=dt)/d.duration;
    d.g.position.copy(d.start).multiplyScalar(1-u);d.g.position.x+=Math.sin(u*6+d.phase)*.64;
    d.g.position.y+=.32*Math.cos(u*7+d.phase);d.g.rotation.z=time*1.7+d.phase;d.cage.rotation.y=time*2;
    if(d.g.position.z>-.82){burst(d,false);if(!playing)break}
   }
  }else pool.forEach(d=>d.g.visible=false);
  digits.forEach((f,i)=>f(Math.floor(score/10**(2-i))%10));hp.forEach((m,i)=>m.visible=i<lives);
  return {score,lives,playing,cool}
 }
 return {scene,camera,step,fire,pulse,reset,pool}
}
