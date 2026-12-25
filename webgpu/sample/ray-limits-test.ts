// The limits on the light of one ray follow the exposure. The same scene in a unit 128 times as large, with an exposure
// 128 times as small, is the same picture, down to the bounced light and the reflections of the things that glow.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const width = 480, height = 300;
  const target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(45, width / height, 0.05, 60);
  camera.position.set(0, 1.6, 5);
  camera.lookAt(0, 0.4, 0);
  const add = (geometry: T.BufferGeometry, material: T.Material, x: number, y: number, z: number) => {
    const mesh = new T.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    scene.add(mesh);
  };
  const ball = new T.SphereGeometry(0.3, 48, 24);
  // Three floors side by side, from polished to matte, and metal on each.
  [0.15, 0.35, 0.9].forEach((roughness, i) => {
    add(new T.BoxGeometry(1.4, 0.2, 6), new T.MeshStandardMaterial({ color: 0x808080, roughness }), 1.5 * (i - 1), -0.1, 0);
    add(ball, new T.MeshStandardMaterial({ color: 0xd0b070, metalness: 1, roughness }), 1.5 * (i - 1) - 0.35, 0.3, 0.6);
  });
  const glows = [0xff5030, 0x40ff60, 0x5070ff].map((emissive, i) => {
    const material = new T.MeshStandardMaterial({ color: 0, emissive });
    add(ball, material, 1.5 * (i - 1) + 0.35, 0.5, 0);
    return material;
  });

  const picture = async (options: HybridOptions, unit: number) => {
    // Four times white, before the exposure.
    for (const glow of glows) glow.emissiveIntensity = 4 * unit;
    renderer.toneMappingExposure = 1 / unit;
    const pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, diffuseSamples: 4, reflectionSamples: 4, denoiser: "temporal", upscaler: "off", ...options });
    for (let i = 0; i < 50; i++) {
      await next();
      renderer.setRenderTarget(target);
      pass.render(scene, camera);
      renderer.setRenderTarget(null);
      if (!pass.stats.active) throw new Error("tracing inactive " + pass.stats.rasterReason);
    }
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array;
    pass.dispose();
    const stride = pixels.length / height / 4, light = new Float32Array(3 * width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++)
      light[3 * (y * width + x) + c] = T.DataUtils.fromHalfFloat(pixels[4 * (y * stride + x) + c]!) / unit;
    return light;
  };
  const modes: [string, HybridOptions][] = [
    ["probes", {}],
    ["rays of each receiver", { screenProbes: false }],
    ["one frame", { denoiser: "off", radianceCache: false }],
  ];
  for (const [name, options] of modes) {
    const small = await picture(options, 1), large = await picture(options, 128);
    let difference = 0, sum = 0;
    // What glows is the same in any case.
    small.forEach((v, i) => { if (v < 1) { difference += Math.abs(v - large[i]!); sum += v; } });
    console.log("ray limits", name, (100 * difference / sum).toFixed(2) + "%");
    if (!(sum > 0.01 * small.length)) throw new Error("no light in the picture with " + name);
    if (!(difference < 0.02 * sum)) throw new Error("the unit of the lamps changes the picture with " + name);
  }
  console.log("ray limit checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
