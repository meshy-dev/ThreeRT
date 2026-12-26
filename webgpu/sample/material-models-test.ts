// Same panels in three views: raw Three, the hybrid camera and a mirror.
// The orthographic camera stands between the two planes. When it turns
// around the columns reverse, so compare corresponding samples, not x to x.
/// <reference types="@webgpu/types" />
import * as T from "three/webgpu";
import { float, lights, screenUV, uniform, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
import { rayTraced } from "@threert/three/nodes";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: {sys:{shot(path:string):void;exit(code:number):void}};
const next=()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));
function check(v:unknown,reason:string){if(!v)throw Error(reason)}

function data(rgb:number[],width=rgb.length) {
  const bytes=new Uint8Array(rgb.flatMap(c=>[c>>16,c>>8&255,c&255,255]));
  const map=new T.DataTexture(bytes,width,rgb.length/width);
  map.minFilter=map.magFilter=T.NearestFilter;
  map.needsUpdate=true;
  return map;
}

async function main(){
  const r=new T.WebGPURenderer({canvas:__threertGpuCanvas,antialias:false});
  r.setSize(innerWidth,innerHeight,false);
  await r.init();
  const pass=createHybridPass(r,{shadows:true,aoSamples:0,reflectionSamples:1,lightRadius:0,
    reflectionMode:"hardware",denoiser:"off",rayScale:1,diffuseSamples:0,diagnostics:true});
  const camera=new T.OrthographicCamera(-4.5,4.5,4.5,-4.5,.1,16);
  camera.position.z=2;
  const scene=new T.Scene();
  const mirror=new T.Mesh(new T.PlaneGeometry(11,11),new T.MeshStandardNodeMaterial({metalness:1,roughness:.025}));
  mirror.name="mirror";
  const sun=new T.DirectionalLight(0xffffff,1);
  sun.position.set(0,0,-5);
  // Deliberately no shadow map. A reflected object still gets the light.
  const ambient=new T.AmbientLight(0xffffff,.4);
  scene.add(mirror,sun,ambient);

  const shared=new T.PlaneGeometry(2.4,2.4);
  const panels:T.Mesh<T.PlaneGeometry,T.Material>[]=[];
  function grid(materials:T.Material[]){
    scene.remove(...panels);
    panels.length=0;
    materials.forEach((mat,i)=>{
      const o=new T.Mesh(shared,mat);
      o.name=String(i);
      o.rotation.y=Math.PI;
      o.position.set((i%3-1)*3,(1-Math.floor(i/3))*3,4);
      panels.push(o);scene.add(o);
    });
  }
  let shadowLights=0;
  function validate(models:string[],risk:number[]=[]){
    const stats=pass.stats;
    check(stats.active && stats.instances===10 && stats.lights===shadowLights,JSON.stringify(stats));
    for(const [i,name] of models.entries()){
      const row=pass.diagnostics?.draws.find(d=>d.object===String(i));
      check(row?.hitModel===name && row.coverage===(risk.includes(i)?"risk":"full"),"hit "+i+" "+JSON.stringify(row));
    }
  }
  async function capture(prefix:string,models:string[],risk:number[]=[]){
    for(const view of ["direct","camera","mirror"]){
      await next();
      camera.lookAt(0,0,view==="mirror"?0:4);
      if(view==="direct")r.render(scene,camera);
      else {
        pass.render(scene,camera);
        validate(models,risk);
        if(view==="mirror")check(!pass.stats.blasBuilds && !pass.stats.tlasBuilt,"camera turn changed geometry");
      }
      __native.sys.shot(__THREERT_SHOT_DIR__+"/models-"+prefix+"-"+view+".png");
    }
  }

  const map=data([0xff0000]);
  const ink=uniform(new T.Vector3(1,0,0));
  const classic=new T.MeshPhongMaterial({color:0x131313,shininess:20});
  const property=new T.MeshPhongNodeMaterial({color:0x131313,shininess:20});
  const phong=new T.MeshPhongNodeMaterial({color:0x131313});
  phong.shininessNode=float(20);
  phong.specularNode=vec3(ink);
  const sss=new T.MeshSSSNodeMaterial({color:0x161616});
  sss.thicknessColorNode=vec3(ink);
  sss.thicknessAttenuationNode=float(1);
  sss.thicknessAmbientNode=float(.75);
  const control=new T.MeshStandardNodeMaterial({color:0x000000,roughness:1});
  control.emissiveNode=vec3(ink);
  grid([classic,new T.MeshMatcapMaterial({matcap:map}),new T.MeshToonMaterial({gradientMap:map}),
    property,new T.MeshMatcapNodeMaterial({matcap:map}),new T.MeshToonNodeMaterial({gradientMap:map}),
    phong,sss,control]);
  await pass.compileAsync(scene,camera);
  for(const name of ["red","blue"]){
    const red=name==="red";
    ink.value.set(+red,0,+!red);
    classic.specular.setRGB(+red,0,+!red);
    property.specular.copy(classic.specular);
    map.image.data!.set([red?255:0,0,red?0:255,255]);
    map.needsUpdate=true;
    await capture(name,["phong","matcap","toon","phong","matcap","toon","phong","sss","standard"]);
  }

  // Vary view-derived texture coordinates, signed light angles, independent
  // Phong inputs, thin back lighting, and a camera-only node with its override.
  const colors=data([0xe01010,0x007000,0x3535bb,0x7f3711,0x252525,0xe2ae20,0x249def,0xcd4481,0x16dd70],3);
  const gradient=data([0x330000,0x990000,0xff0000]);
  const strength=data([0x220000,0xc00000]);
  strength.channel=1;
  const highlight=new T.MeshPhongMaterial({shininess:12,specular:0xffffff,specularMap:strength,color:0});
  const gloss=uniform(5);
  const shiny=new T.MeshPhongNodeMaterial({color:0});
  shiny.shininessNode=gloss;
  shiny.specularNode=vec3(.6);
  const thin=new T.MeshSSSNodeMaterial({color:0,roughness:1});
  thin.thicknessColorNode=vec3(1,0,0);
  thin.thicknessAttenuationNode=float(.7);
  thin.thicknessAmbientNode=float(0);
  thin.thicknessScaleNode=float(1);
  const layer=new T.MeshStandardNodeMaterial({color:0,roughness:1});
  layer.emissiveNode=vec3(screenUV,0);
  const alternate=new T.MeshStandardNodeMaterial({color:0,roughness:1});
  alternate.emissiveNode=rayTraced(vec3(screenUV,0),vec3(0,1,0));
  grid([new T.MeshMatcapNodeMaterial({matcap:colors}),new T.MeshMatcapMaterial(),new T.MeshToonMaterial({gradientMap:gradient}),
    highlight,shiny,thin,layer,new T.MeshNormalMaterial(),alternate]);
  const tilted=new T.PlaneGeometry(2.4,2.4);
  const normals=tilted.getAttribute("normal");
  for(let i=0;i<normals.count;i++)normals.setXYZ(i,.68,.68,.2742);
  panels[0].geometry=panels[1].geometry=tilted;
  const mapped=new T.PlaneGeometry(2.4,2.4);
  mapped.setAttribute("uv1",new T.Float32BufferAttribute([.2,.5,.2,.5,.2,.5,.2,.5],2));
  panels[3].geometry=mapped;
  const types=["matcap","matcap","toon","phong","phong","sss","standard","normal","standard"];
  await capture("front",types,[6]);
  gloss.value=20;
  colors.offset.set(-.65,-.65);
  strength.offset.x=.5;
  await capture("edited",types,[6]);
  // Leave the primary mirror's narrow glint outside the measurement.
  sun.position.set(1.25,0,5);
  await capture("back",types,[6]);

  // Exercise both light storage paths with identical geometry: up to three
  // lights have a fixed place, and with a fourth every pixel has slots.
  // Local overrides, including an empty one, never inherit that source.
  scene.remove(sun,ambient);
  const group=[0xff0000,0xff0000,0xff0000,0x0000ff].map((color,i)=>{
    const light=new T.DirectionalLight(color,i===3 ? 1 : 1/3);
    light.position.set(0,0,-5);
    light.castShadow=true;
    return light;
  });
  scene.add(...group.slice(0,3));
  shadowLights=3;
  const all=new T.MeshLambertMaterial();
  const none=new T.MeshLambertNodeMaterial();
  const local=new T.MeshLambertNodeMaterial();
  const green=new T.DirectionalLight(0x00ff00,1);
  green.position.set(0,0,-5);
  green.updateMatrixWorld(); // Not attached to the scene traversal.
  none.lightsNode=lights([]);
  local.lightsNode=lights([green]);
  grid([all,none,local,all,none,local,all,none,local]);
  const lambert=Array<string>(9).fill("lambert");
  await capture("three",lambert);
  scene.add(group[3]);
  shadowLights=4;
  await capture("four",lambert);
  scene.remove(group[3]);
  shadowLights=3;
  await capture("restore",lambert);
  await next();
  pass.dispose();r.dispose();
  console.log("material model checks passed");
  __native.sys.exit(0);
}
main().catch(e=>{console.error(String(e),e.stack);__native.sys.exit(1)});
