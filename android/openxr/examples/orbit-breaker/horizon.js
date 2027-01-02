// The sky, hull reflections and atmospheric rim use the same world-space
// lighting. Sample the panorama directly, without a dynamic cube pass.
export function horizon(T, nodes, scene, planet, belts) {
  const {color, float, mix, normalView, positionLocal, positionViewDirection, sin, uniform} = nodes;
  const clock = uniform(0);
  const flare = uniform(0);
  const p = positionLocal.normalize();
  const curl = sin(p.x.mul(8).add(clock)).mul(sin(p.z.mul(7).sub(clock)));
  const latitude = p.y.mul(29).add(curl.mul(1.6));
  const clouds = sin(latitude.add(sin(latitude.mul(2.3)).mul(.38))).mul(.5).add(.5);
  const bands = mix(color(0x502675), color(0xff9767), clouds);
  const sun = p.dot(nodes.vec3(-.93,.27,-.24)).smoothstep(-.18,.45);
  const shadow = p.y.add(p.z.mul(.23)).abs().smoothstep(.028,.095).mul(.67).add(.33);
  const rim = float(1).sub(normalView.dot(positionViewDirection).saturate()).pow(3);
  const atmosphere = mix(color(0x72bfff), color(0x72fff6), flare);
  const gas = new T.MeshBasicNodeMaterial();
  gas.colorNode = mix(color(0x0b0b20), bands, sun.mul(shadow)).add(atmosphere.mul(rim).mul(flare.add(1.4)));
  planet.add(new T.Mesh(new T.SphereGeometry(8,64,40),gas));

  const sky = new T.DataTexture(new Uint8Array(globalThis.__orbitSky),2048,1024);
  sky.colorSpace=T.SRGBColorSpace;
  sky.wrapS=T.RepeatWrapping;
  sky.magFilter=sky.minFilter=T.LinearFilter;
  sky.needsUpdate=true;
  const backdrop=new T.MeshBasicNodeMaterial({side:T.BackSide,depthWrite:false});
  backdrop.colorNode=nodes.texture(sky,nodes.equirectUV(positionLocal.normalize())).rgb;
  const dome=new T.Mesh(new T.SphereGeometry(105,64,32),backdrop);
  dome.renderOrder=-1;
  scene.add(dome);

  const alloy=new T.MeshBasicNodeMaterial();
  const reflected=nodes.texture(sky,nodes.equirectUV(nodes.reflectVector)).rgb;
  const key=nodes.normalWorld.dot(nodes.vec3(-.456,.206,-.865)).max(0);
  alloy.colorNode=color(0x161c35).add(reflected.mul(rim.mul(2).add(.56)))
    .add(color(0xffb67e).mul(key.pow(5)).mul(.48))
    .add(color(0x47ecff).mul(rim).mul(flare.add(.12)));

  // Local additive falloff around the aperture, without a fullscreen bloom pass.
  function portal(gate){
    const glow=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false,blending:T.AdditiveBlending});
    const distance=positionLocal.xy.length().sub(3.83).abs();
    glow.colorNode=mix(color(0x4388ff),color(0x66fff2),flare);
    glow.opacityNode=distance.mul(-5).exp().mul(flare.mul(.6).add(.36));
    gate.add(new T.Mesh(new T.RingGeometry(2.55,5.1,96),glow));
    const shell=new T.InstancedMesh(new T.BoxGeometry(),alloy,144);
    const panel=new T.Object3D();
    for(let i=0;i<shell.count;i++){
      const a=i*Math.PI*2/shell.count;
      panel.position.set(4.24*Math.sin(a),4.24*Math.cos(a),-.12);
      panel.rotation.set(.16,0,-a,'ZXY');
      panel.scale.set(.16,i%12===0?.88:.34,.48);
      panel.updateMatrix();
      shell.setMatrixAt(i,panel.matrix);
    }
    gate.add(shell);
  }

  // One instanced draw for the orbital debris. Keep this RNG independent
  // of gameplay so changing the art never changes the spawn sequence.
  const rocks = new T.InstancedMesh(new T.IcosahedronGeometry(1,0),
    new T.MeshStandardMaterial({flatShading:true,roughness:.9}),480);
  const o = new T.Object3D();
  let seed=104;
  const rand=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
  for(let i=0;i<rocks.count;i++){
    const a=rand()*Math.PI*2, r=10.5+rand()*4, s=.035+.23*rand()**3;
    o.position.set(Math.cos(a)*r,Math.sin(a)*r,(rand()-.5)*.9);
    o.rotation.set(a,rand()*6,rand()*6);
    o.scale.set(s*1.7,s,s*.75);
    o.updateMatrix();
    rocks.setMatrixAt(i,o.matrix);
    rocks.setColorAt(i,new T.Color(i%5?0xbb889b:0xffce8e));
  }
  belts.add(rocks);
  function updateSky(time,cool){
    rocks.rotation.z=time*.035;
    clock.value=time*.16;
    flare.value=Math.max(0,(cool-6.1)/.9);
  }
  return {alloy,portal,updateSky};
}
