// A small target, a few frames and the mean radiance of a disk, for fixtures
// that check how much light a surface sends back.
import * as T from "three/webgpu";
import { createHybridPass, type HybridOptions } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

export const level = 0.5;
export function uniformSky() {
  const data = new Float32Array(64 * 32 * 4).fill(1);
  const sky = new T.DataTexture(data, 64, 32, T.RGBAFormat, T.FloatType);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.minFilter = sky.magFilter = T.LinearFilter;
  sky.needsUpdate = true;
  return sky;
}

function white() {
  const map = new T.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  map.needsUpdate = true;
  return map;
}

export async function furnace() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const size = 96;
  const target = new T.RenderTarget(size, size, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(size, size) });
  const camera = new T.PerspectiveCamera(30, 1, 0.1, 20);
  camera.position.z = 4;

  // Mean radiance over a disk around the middle, or around a point as a share of the picture.
  const read = async (half: number, left = 0.5, top = 0.5) => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, size, size) as Uint16Array;
    const stride = pixels.length / size / 4;
    let sum = 0, count = 0;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size - left, dy = (y + 0.5) / size - top;
      if (dx * dx + dy * dy > half * half) continue;
      for (let c = 0; c < 3; c++) sum += T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + c]!);
      count += 3;
    }
    return sum / count;
  };
  const failures: string[] = [];
  const draw = async (scene: T.Scene, options: HybridOptions, half = 0.2, move?: (frame: number) => void) => {
    const pass = createHybridPass(renderer, {
      shadows: false, denoiser: "temporal", upscaler: "off", rayScale: 1, aoSamples: 0, ...options,
    });
    renderer.setRenderTarget(target);
    for (let i = 0; i < 12; i++) {
      await next();
      move?.(i);
      pass.render(scene, camera);
      if (!pass.stats.active) throw Error(JSON.stringify(pass.stats));
    }
    renderer.setRenderTarget(null);
    const value = await read(half);
    pass.dispose();
    return value;
  };
  const check = (name: string, value: number, expected: number, tolerance: number) => {
    const error = value / expected - 1;
    const line = name + " " + value.toFixed(4) + " / " + expected.toFixed(4) + " " + (100 * error).toFixed(2) + "%";
    console.log("furnace " + line);
    if (!(Math.abs(error) <= tolerance)) failures.push(line);
  };

  const sources: Record<string, (scene: T.Scene) => void> = {
    environment(scene) { scene.environment = uniformSky(); scene.environmentIntensity = level; },
    ambient(scene) { scene.add(new T.AmbientLight(0xffffff, level * Math.PI)); },
    hemisphere(scene) { scene.add(new T.HemisphereLight(0xffffff, 0xffffff, level * Math.PI)); },
    mixed(scene) {
      sources.environment!(scene);
      scene.environmentIntensity = level / 2;
      scene.add(new T.AmbientLight(0xffffff, level * Math.PI / 4), new T.HemisphereLight(0xffffff, 0xffffff, level * Math.PI / 4));
    },
  };
  const world = (source: string) => {
    const scene = new T.Scene();
    sources[source]!(scene);
    return scene;
  };
  const both = { diffuseSamples: 8, reflectionSamples: 8 };
  const lobes: Record<string, HybridOptions> = {
    both, diffuse: { diffuseSamples: 8, reflectionSamples: 0 }, reflection: { diffuseSamples: 0, reflectionSamples: 8 },
    adaptive: { ...both, raySampling: "adaptive" },
    "adaptive reflection": { diffuseSamples: 0, reflectionSamples: 8, raySampling: "adaptive" },
    bounces: { ...both, diffuseBounces: 3, reflectionBounces: 2 },
    "sorted bounces": { ...both, diffuseBounces: 3, reflectionBounces: 2, materialBinning: true },
  };

  // A lone sphere sees only the sky. A white metal reflects all of it at
  // every roughness and a white diffuse surface scatters all of it.
  const materials: Record<string, () => T.Material> = {
    lambert: () => new T.MeshLambertMaterial({ color: 0xffffff }),
    matte: () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }),
    satin: () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
    mirror: () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.02, metalness: 1 }),
    metal: () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6, metalness: 1 }),
    "matte metal": () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1 }),
    "mapped metal": () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 1, roughnessMap: white() }),
    coated: () => new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, clearcoat: 1, clearcoatRoughness: 0.1 }),
  };
  const finish = (name: string) => {
    if (failures.length) throw Error("Energy error:\n" + failures.join("\n"));
    console.log(name + " checks passed");
    __native.sys.exit(0);
  };
  return { camera, draw, read, check, sources, world, both, lobes, materials, failures, finish };
}

export function start(main: () => Promise<void>) {
  main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
}
