import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { prepareMaterials, materialStats } from "../../runtime/materials.ts";
import { installRenderer, readTargetPixels } from "../../runtime/renderer.ts";

Object.assign(globalThis, { THREE, TSL });

const vertexShader = "varying vec2 v; void main(){ v=uv; gl_Position=vec4(position.xy,0.,1.); }";
function setup() {
  // No GPU device or WebGL context is obtained by constructing an uninitialized renderer.
  const renderer: any = new THREE.WebGPURenderer({
    canvas: { width: 64, height: 64, style: {}, addEventListener() {}, removeEventListener() {} } as any,
  });
  prepareMaterials(renderer, null);
  return renderer;
}

test("renderer configuration is idempotent and reports actual backing dimensions", () => {
  const messages: unknown[] = [];
  installRenderer(m => messages.push(m));
  const renderer = {
    backend: { isWebGPUBackend: true }, _getFallback: () => {}, coordinateSystem: 2001,
    domElement: { width: 1280, height: 720 }, render() {}, _updateCamera() {},
  };
  const configure = (globalThis as any).__threeRTConfigure;
  configure(renderer);
  configure(renderer);
  renderer.render();
  renderer.render();
  renderer.domElement.height = 540;
  renderer.render();
  assert.equal(renderer._getFallback, null);
  assert.deepEqual(messages, [
    { type: "backing", width: 1280, height: 720 }, { type: "backing", width: 1280, height: 540 },
  ]);
  assert.throws(() => configure({ backend: {} }), /requires a WebGPU backend/);
});

test("ordinary materials retain the native path and a second install costs no traversal", () => {
  const r = setup();
  const hook = r.library.fromMaterial;
  prepareMaterials(r, { traverse() { throw Error("unexpected walk"); } });
  assert.equal(r.library.fromMaterial, hook);
  const ordinary = new THREE.MeshStandardMaterial();
  assert.equal(r.library.fromMaterial(ordinary).isMeshStandardNodeMaterial, true);
  const node = new THREE.MeshBasicNodeMaterial();
  assert.equal(r.library.fromMaterial(node), node);
  assert.equal(materialStats(r)?.shaders, 0);
});

test("GLSL maps to a node graph, including texture fetches, conditional returns and discard", () => {
  const r = setup();
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader: [
      "varying vec2 v; uniform sampler2D source; uniform float strength; uniform vec3 tint;",
      "void main(){ vec4 prior=texelFetch(source,ivec2(gl_FragCoord.xy),0);",
      "if(strength<.1){gl_FragColor=prior;return;}",
      "if(v.x<.1)discard;gl_FragColor=vec4(mix(prior.rgb,tint,strength),prior.a);}",
    ].join("\n"),
    uniforms: { source: { value: new THREE.RenderTarget(8, 8).texture }, strength: { value: .5 }, tint: { value: new THREE.Color() } },
  });
  const node = r.library.fromMaterial(material);
  assert.ok(node.vertexNode.isNode && node.fragmentNode.isNode);
  assert.deepEqual(materialStats(r), { shaders: 1, patches: 0, sprites: 0, fallbacks: 0, reasons: [] });
});

test("stock onBeforeCompile remains lit and can patch geometry and color with a bounded loop", () => {
  const r = setup();
  const material = new THREE.MeshPhysicalMaterial();
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader.replace("#include <begin_vertex>", "transformed.y += .15;");
    shader.uniforms.mixWeights = { value: [.2, .3, .5] };
    shader.fragmentShader = "uniform float mixWeights[3];\n" + shader.fragmentShader.replace(
      "#include <color_fragment>",
      "{ float weights[3]=float[3](.5,.3,.2); float w=0.; for(int j=0;j<3;j++) w+=mixWeights[j]*weights[j]; diffuseColor.rgb*=w; }"
    );
  };
  const node = r.library.fromMaterial(material);
  assert.ok(node.isMeshPhysicalNodeMaterial && node.positionNode && node.colorNode);
  assert.equal(materialStats(r)?.patches, 1);
  assert.equal(materialStats(r)?.fallbacks, 0);
});

test("unsupported statements produce bounded diagnostics without evaluating guest text", () => {
  const r = setup();
  for (let i = 0; i < 10; i++) r.library.fromMaterial(new THREE.ShaderMaterial({
    vertexShader, fragmentShader: "void main(){gl_FragColor=unsupported" + i + "(1.);}",
  }));
  const stats = materialStats(r)!;
  assert.equal(stats.fallbacks, 10);
  assert.equal(stats.reasons.length, 8);
  stats.reasons.length = 0;
  assert.equal(materialStats(r)?.reasons.length, 8);
});

test("readback converts GL origin, reverses rows, and releases the target while mapping", async () => {
  const target = { width: 5, height: 6 };
  let current: object | null = target;
  const renderer = {
    getRenderTarget: () => current,
    setRenderTarget: (value: object | null) => { current = value; },
    getActiveCubeFace: () => 0, getActiveMipmapLevel: () => 0, hasInitialized: () => true,
    async readRenderTargetPixelsAsync(...args: any[]) {
      assert.equal(current, null);
      assert.deepEqual(args, [target, 1, 3, 1, 2, 0, 0]);
      return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    },
  };
  const buffer = new Uint8Array(8);
  await readTargetPixels.call(renderer, target, 1, 1, 1, 2, buffer);
  assert.equal(current, target);
  assert.deepEqual([...buffer], [5, 6, 7, 8, 1, 2, 3, 4]);
  await assert.rejects(readTargetPixels.call(renderer, target, 0, 5, 1, 2, buffer), /outside/);
});

test("unresolved overloads, recursion and invalid swizzle destinations reject translation", () => {
  for (const [code, reason] of [
    ["float f(float v){return v;} float f(int v){return 1.;} void main(){gl_FragColor=vec4(f(1.));}",/overload/],
    ["float f(float v){return f(v);} void main(){gl_FragColor=vec4(f(1.));}",/recursion/],
    ["void main(){vec4 v=vec4(1.);v.ww=vec2(0.);gl_FragColor=v;}",/repeated swizzle/],
  ] as const) {
    const r = setup();
    r.library.fromMaterial(new THREE.ShaderMaterial({ vertexShader, fragmentShader:code }));
    const stats = materialStats(r)!;
    assert.equal(stats.fallbacks, 1);
    assert.match(JSON.stringify(stats.reasons), reason);
  }
});

test("large fragment branches guard dependent sampling, keep loop joins compact and merge all outputs", () => {
  const r = setup();
  r.hasFeature = () => false;
  const source = new THREE.ShaderMaterial({
    vertexShader, uniforms: { amount: { value: 2 }, tex: { value: new THREE.Texture() } },
    fragmentShader: `
      uniform sampler2D tex;
      uniform float amount;
      void main(){
        vec4 val=vec4(.75);
        float a=0.;
        if(amount>1.){
          for(int j=0;j<12;j++){
            if(val.x>amount) val*=.75;
            else val+=texture2D(tex,val.yz);
          }
          a=val.w;
        }else {a=amount;}
        gl_FragColor=vec4(val.rgb,a);
      }`,
  });
  const shader = r.library.fromMaterial(source);
  assert.equal(materialStats(r)?.fallbacks, 0);
  const builder: any = new THREE.WGSLNodeBuilder(null as any, r);
  builder.setShaderStage("fragment");
  const {code, result} = builder.flowStagesNode(shader.fragmentNode, "vec4");
  const [outside, taken, other] = code.split(/\bif \(|\} else \{/);
  assert.doesNotMatch(outside + other, /textureSample/);
  assert.equal(taken.match(/textureSample\(/g)?.length, 12);
  assert.equal(taken.match(/select\(/g)?.length, 12);
  const outputs = new Set<string>(result.match(/nodeVar\d+/g));
  assert.equal(outputs.size, 2);
  for (const target of outputs) {
    assert.ok(taken.includes(target + " = "));
    assert.ok(other.includes(target + " = "));
  }
});

test("a live uniform test can bypass only a proven identity reduction", () => {
  const build = (predicate: string, extra = "") => {
    const r = setup();
    r.hasFeature = () => false;
    const source = new THREE.ShaderMaterial({
      uniforms: { table: { value: new Float32Array(40) } },
      vertexShader: `
        uniform vec4 table[10];
        void main(){
          float total=.25;
          for(int index=0;index<10;index++){
            vec4 sampleRow=table[index];
            float value=sampleRow.x*sampleRow.z;
            if(${predicate}){total+=sampleRow.y;}
            ${extra}
          }
          gl_Position=vec4(total,0.,0.,1.);
        }`,
      fragmentShader: "void main(){gl_FragColor=vec4(1.);}",
    });
    const shader = r.library.fromMaterial(source);
    assert.equal(materialStats(r)?.fallbacks, 0);
    const builder: any = new THREE.WGSLNodeBuilder(null as any, r);
    builder.setShaderStage("vertex");
    return builder.flowStagesNode(shader.vertexNode, "vec4").code;
  };
  for (const predicate of ["value>0.", "value<0."]) {
    const code = build(predicate);
    assert.equal(code.match(/!= 0\.0/g)?.length, 10);
    assert.ok(code.indexOf("if (") > 0 && code.indexOf("if (") < code.indexOf("select("));
  }
  for (const predicate of ["value>=0.", "value==0.", "value>-.5", "value+.25>0."]) {
    assert.doesNotMatch(build(predicate), /!= 0\.0/);
  }
  assert.doesNotMatch(build("value>0.", "total+=.1;"), /!= 0\.0/);
});

test("nested loops, lexical samplers and an explicit color uniform translate without a fallback", () => {
  const r = setup();
  const image = new THREE.Texture();
  const source = new THREE.ShaderMaterial({
    vertexShader,
    uniforms: { albedo: { value: image }, color: { value: new THREE.Color(0.4,0.3,0.2) } },
    fragmentShader: [
      "uniform sampler2D albedo; uniform vec3 color; varying vec2 v;",
      "vec3 sampleAt(vec2 p){return texture2D(albedo,p).rgb;}",
      "void main(){float albedo=.1; vec3 total=vec3(0.);",
      "for(int i=0;i<2;i++) for(int j=0;j<2;j++) total+=sampleAt(v+vec2(float(i),float(j))*.003);",
      "gl_FragColor=vec4(color+total*albedo,1.);}",
    ].join("\n"),
  });
  const node=r.library.fromMaterial(source);
  assert.equal(materialStats(r)?.fallbacks,0);
  assert.equal(materialStats(r)?.shaders,1);
  assert.ok(node.fragmentNode?.isNode);
});
