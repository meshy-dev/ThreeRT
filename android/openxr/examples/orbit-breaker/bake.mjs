// Bake once on the build machine. Sample 3D noise on the sphere so the
// panorama wraps at the meridian and has no singularity at the poles.
import {writeFileSync} from 'node:fs';
const W=2048,H=W/2, pixels=new Uint8Array(W*H*4);
let seed=621;
const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
const grid=Float32Array.from({length:64**3},random);
const value=(x,y,z)=>grid[(x&63)+((y&63)<<6)+((z&63)<<12)];
const ease=t=>t*t*(3-2*t), mix=(a,b,t)=>a+t*(b-a);
function noise(x,y,z){
  const i=Math.floor(x),j=Math.floor(y),k=Math.floor(z);
  const u=ease(x-i),v=ease(y-j),w=ease(z-k);
  const layer=h=>mix(mix(value(i,j,h),value(i+1,j,h),u),
    mix(value(i,j+1,h),value(i+1,j+1,h),u),v);
  return mix(layer(k),layer(k+1),w);
}
function cloud(x,y,z){
  let sum=0, weight=.52;
  for(let i=0;i<8;i++){
    sum+=weight*noise(x,y,z);
    const next=y*2.09+3;
    y=z*2.09-5; z=x*2.09; x=next;
    weight*=.51;
  }
  return sum;
}
const sq=x=>x*x;
const film=x=>Math.min(255,Math.round(255*(1-Math.exp(-x))));
for(let j=0;j<H;j++){
  const latitude=Math.PI*((j+.5)/H-.5), y=Math.sin(latitude), r=Math.cos(latitude);
  for(let i=0;i<W;i++){
    const a=2*Math.PI*((i+.5)/W-.5), x=r*Math.cos(a), z=r*Math.sin(a);
    const warp=cloud(3*x,3*y,3*z)-.5;
    const d=y+.46*x-.09+.45*warp;
    const smoke=cloud(8*x+warp,8*y,8*z+warp);
    const veins=cloud(25*x,27*y+warp*4,25*z);
    const gas=Math.exp(-8*d*d)*Math.pow(smoke,3)*3.8;
    const edge=Math.exp(-Math.abs(d+.26*(smoke-.5))*16)*Math.pow(veins,3)*6;
    const dark=1-.87*Math.exp(-Math.abs(d+.07+.36*(veins-.5))*32);
    const teal=ease(Math.min(1,Math.max(0,.55+1.6*x+warp)));
    // Warm binary sunrise just outside the left edge of the portal.
    const dx=x+.456, dy=y-.206;
    const dist=Math.sqrt(sq(dx)+sq(dy)+sq(z+.865));
    const star=4*Math.exp(-dist*110)+.6*Math.exp(-dist*10)+.07*Math.exp(-dist*2);
    const spike=z<0?Math.exp(-Math.abs(dy)*520-Math.abs(dx)*8):0;
    const dust=(random()>.997?random()**2*.62:0)+random()*.012;
    const I=4*(j*W+i);
    pixels[I]=film(.012+dark*(gas*mix(.53,.05,teal)+edge*mix(1.7,.13,teal))+star*2+spike+dust);
    pixels[I+1]=film(.021+dark*(gas*mix(.09,.37,teal)+edge*mix(.45,.9,teal))+star*.96+spike*.6+dust);
    pixels[I+2]=film(.07+dark*(gas*.69+edge*1.18)+star*.43+spike*.38+dust);
    pixels[I+3]=255;
  }
}
writeFileSync('out/sky.rgba',pixels);
