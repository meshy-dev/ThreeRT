// One mirror and one movable emitter. Nothing else can contribute a valid
// color lookup. Exercise both paths with accumulation and spatial filters off.
import * as THREE from "three/webgpu";
import { createHybridPass, type ReflectionMode } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new THREE.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(46, innerWidth / innerHeight, 0.1, 45);
  camera.position.set(0, 1.45, 6.75);
  camera.lookAt(0, -0.35, 0);
  // Without motion data the sample weights assume a dielectric. Use one so
  // every mode weights partial hits on a silhouette the same way.
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(28, 24),
    new THREE.MeshPhysicalMaterial({ color: 0, metalness: 0, ior: 2.333, roughness: 0.03125 }));
  floor.rotation.x = -Math.PI / 2;
  const geometry = new THREE.BoxGeometry(1.6,1.4,0.3);
  const colors = new THREE.Float32BufferAttribute(new Float32Array(3*geometry.attributes.position.count).fill(1),3);
  geometry.setAttribute("color",colors);
  const uv = geometry.attributes.uv;
  for (let i=0;i<uv.count;i++) uv.setXY(i,.25,.5);
  const map = new THREE.DataTexture(new Uint8Array([255,255,255,255, 50,170,255,255]),2,1);
  map.needsUpdate = true;
  const light = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial({map, vertexColors:true}), 1);
  scene.add(floor, light);
  function move(x: number, y: number) {
    light.setMatrixAt(0, new THREE.Matrix4().makeTranslation(x,y,-1));
    light.instanceMatrix.needsUpdate = true;
  }
  // Four samples resolve in quarter steps. Choose exactly representable
  // linear colors whose quarter steps stay clear of sRGB rounding edges
  // when the reuse path reads a half-float copy of the camera color.
  const orange = new THREE.Color(.625,.125,0);
  const cyan = new THREE.Color(0,.25,.625);
  function tint(value: THREE.ColorRepresentation) {
    light.setColorAt(0,new THREE.Color(value));
    light.instanceColor!.needsUpdate = true;
  }

  async function test(mode: ReflectionMode) {
    const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 4,
      reflectionMode: mode, reflectionCounters: true, denoiser: "off" });
    const sample = async (name: string, expected: boolean, shot = false) => {
      await next();
      pass.render(scene, camera);
      const { active, reflectionMode, reflectionHistory } = pass.stats;
      check(active && reflectionMode === mode, "Reflection pass unavailable");
      if (shot) __native.sys.shot(__THREERT_SHOT_DIR__ + "/" + mode + "-" + name + ".png");
      const c = await pass.readReflectionCounters();
      const label = mode + " " + name;
      check(c && c.rays > 0 && c.rays <= 4 * pass.stats.rayWidth * pass.stats.rayHeight, label + " counters");
      check(c.hardwareQueries >= c.hardwareHits && c.shadedHits >= 0, label + " invalid hit count");
      if (name !== "hidden") check(c.hardwareHits + c.screenHits > 300, label + " lost mirror");
      if (mode !== "screen-first") check(c.screenHits === 0, label + " unexpected screen march");
      if (mode !== "hit-reuse") check(c.reusedHits === 0, label + " unexpected color reuse");
      const resolved = c.screenHits + c.reusedHits;
      console.log("reflections", label, JSON.stringify(c));
      check(expected && mode !== "hardware" ? reflectionHistory && resolved > 250 : resolved === 0, label + " bad reuse");
    };

    light.visible = true;
    colors.array.fill(1);
    colors.needsUpdate = true;
    map.offset.x = 0;
    light.material.color.set(0xffffff);
    tint(orange);
    move(0,1.19);
    await sample("cold", false, true);
    await sample("warm", true, true);
    move(0.32,1.19);
    await sample("moved", true);
    if (mode !== "hardware") check(pass.stats.movingInstances === 1, "Missing object motion");
    tint(cyan);
    await sample("tinted", false, true);
    await sample("cyan", true, true);
    light.material.color.set(0x44aaff);
    await sample("recolored", false);
    light.material.color.set(0xffffff);
    tint(orange);
    // Include a grazing ray at the centre and both off-axis exits.
    // The fallback must reproduce the hardware result at all three.
    move(0,3.55);
    await sample("edge", false);
    await sample("outside", false, true);
    move(0.25,3.55);
    await sample("edge-right", false);
    await sample("right", false, true);
    move(-0.4,3.85);
    await sample("edge-far", false);
    await sample("far", false, true);
    light.visible = false;
    await sample("hidden", false, true);
    light.visible = true;
    move(0,1.19);
    await sample("returned", false);
    await sample("resumed", true);
    pass.resetHistory();
    await sample("reset", false);
    camera.fov = 59;
    camera.updateProjectionMatrix();
    await sample("cut", false);
    camera.fov = 46;
    camera.updateProjectionMatrix();
    await sample("cut-back", false);
    await sample("stable", true);
    // Neither a UV transform nor a color buffer edit changes the material
    // version, instance placement or BLAS. The very first draw must update.
    tint(0xffffff);
    await sample("white",false);
    await sample("steady",true);
    for (let i=0;i<colors.count;i++) colors.setXYZ(i,1,.35,.1);
    colors.needsUpdate = true;
    await sample("vertex",false,true);
    await sample("vertex-still",true);
    map.offset.x = .5;
    await sample("scroll",false,true);
    await sample("scroll-still",true);
    if (mode !== "hardware") {
      scene.fog = new THREE.FogExp2(0x335577,0.1);
      await sample("fog", false);
      check(pass.stats.reflectionHistoryReason === "medium", "Missing fog rejection reason");
      await sample("fog-stable", false);
      scene.fog = null;
      await sample("fog-cleared", false);
      check(String(pass.stats.reflectionHistoryReason) === "previous-medium", "Reused a fogged view");
      await sample("fog-resumed", true);
      const medium = new THREE.Group();
      medium.userData.threeRTVolume = { color:0x112233, density:0.3 };
      scene.add(medium);
      await sample("local", false);
      medium.visible = false;
      await sample("local-cleared", false);
      await sample("local-resumed", true);
      scene.remove(medium);
      renderer.autoClear = false;
      await sample("composite", false);
      renderer.autoClear = true;
      await sample("restored", false);
      renderer.setSize(innerWidth - 14, innerHeight - 8, false);
      await sample("resized", false);
      await sample("new-size", true);
      renderer.setSize(innerWidth, innerHeight, false);
      const ortho = new THREE.OrthographicCamera(-4,4,2.5,-2.5,0.1,45);
      ortho.position.copy(camera.position);
      ortho.quaternion.copy(camera.quaternion);
      const a = new THREE.RenderTarget(337,211,{ type: THREE.HalfFloatType });
      const b = new THREE.RenderTarget(337,211,{ type: THREE.HalfFloatType, depthTexture:new THREE.DepthTexture(337,211) });
      const view = (target: THREE.RenderTarget, warm: boolean) => {
        renderer.setRenderTarget(target);
        pass.render(scene,ortho);
        check(pass.stats.active && pass.stats.reflectionHistory === warm, mode + " unexpected target history");
        check(renderer.getRenderTarget() === target, "Did not restore target");
      };
      view(a,false);
      view(a,true);
      view(b,false);
      view(b,true);
      renderer.autoClearColor = false;
      view(b,false);
      check(!!pass.stats.reconstructionFallback,"partial color should not be a history source");
      renderer.autoClearColor = true;
      view(b,false);
      view(b,true);
      check(!pass.stats.reconstructionFallback && !pass.stats.reflectionHistoryReason,"failed to recover color history");
      const hdr = new THREE.RenderTarget(innerWidth,innerHeight,
        {type:THREE.HalfFloatType, depthTexture:new THREE.DepthTexture(innerWidth,innerHeight)});
      renderer.setRenderTarget(hdr);
      pass.render(scene,camera);
      check(!pass.stats.reflectionHistory, "changed target carried stale HDR");
      pass.render(scene,camera);
      const hits=await pass.readReflectionCounters();
      check(hits && hits.screenHits+hits.reusedHits>250,"no real color reuse with a sampled depth attachment");
      renderer.setRenderTarget(null);
      hdr.dispose();
      a.dispose();
      b.dispose();
      await sample("canvas", false);
    }
    pass.dispose();
    check(await pass.readReflectionCounters() === null, "Stale counters after dispose");
  }
  for (const mode of ["hardware", "screen-first", "hit-reuse"] as const) await test(mode);
  console.log("reflection checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error)); __native.sys.exit(1); });
