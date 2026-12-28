// Objects with an environment of their own look the same in a mirror as in front of the camera. The mirror comes first:
// nothing but its rays has asked for the pictures by then.
import * as T from "three/webgpu";
import { cubeTexture, normalWorld, pmremTexture, texture, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

type Color = [number, number, number];
/** A world with another color on every side and a bright spot. */
function world(x: number, y: number, z: number): Color {
  const side = (v: number, power = 1) => Math.max(0, v) ** power, spot = side(x * 0.6 + y * 0.6 - z * 0.53, 24) * 200;
  return [30 + 150 * side(x) + spot, 40 + 130 * side(y) + spot, 50 + 160 * side(-x) + 0.5 * spot].map(v => Math.min(255, v)) as Color;
}
function picture(width: number, height: number, direction: (s: number, t: number) => number[]) {
  const data = new Uint8Array(width * height * 4);
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const v = direction((i + 0.5) / width * 2 - 1, (j + 0.5) / height * 2 - 1), length = Math.hypot(...v);
    data.set([...world(v[0]! / length, v[1]! / length, v[2]! / length), 255], (j * width + i) * 4);
  }
  const map = new T.DataTexture(data, width, height);
  map.colorSpace = T.SRGBColorSpace;
  map.magFilter = map.minFilter = T.LinearFilter;
  map.needsUpdate = true;
  return map;
}
function panorama(mapping: T.Mapping = T.EquirectangularReflectionMapping) {
  const map = picture(256, 128, (s, t) => {
    const a = s * Math.PI, b = t * Math.PI / 2;
    return [Math.cos(b) * Math.cos(a), Math.sin(b), Math.cos(b) * Math.sin(a)];
  });
  map.mapping = mapping;
  return map;
}
function box(mapping: T.CubeTextureMapping = T.CubeReflectionMapping) {
  // The first axis of a cube map points the other way.
  const sides: ((s: number, t: number) => number[])[] = [(s, t) => [-1, -t, -s], (s, t) => [1, -t, s], (s, t) => [-s, 1, t],
    (s, t) => [-s, -1, -t], (s, t) => [-s, -t, 1], (s, t) => [s, -t, -1]];
  const map = new T.CubeTexture(sides.map(side => picture(128, 128, side)) as unknown as HTMLImageElement[], mapping);
  map.colorSpace = T.SRGBColorSpace;
  map.needsUpdate = true;
  return map;
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const round = panorama(), cube = box(), made = new T.PMREMGenerator(renderer).fromEquirectangular(round).texture;
  const stripes = new T.DataTexture(new Uint8Array([255, 255, 255, 255, 60, 60, 60, 255]), 2, 1);
  stripes.needsUpdate = true;
  type Options = T.MeshPhysicalNodeMaterialParameters;
  const metal = (roughness: number, options: Options) => new T.MeshPhysicalNodeMaterial({ roughness, metalness: 1, ...options });
  const paint = (roughness: number, options: Options) => new T.MeshPhysicalNodeMaterial({ color: 0xb0b0b0, roughness, ...options });
  const change = <M extends T.Material>(material: M, edit: (material: M) => void) => { edit(material); return material; };
  const kinds: Record<string, () => T.Material> = {
    "metal .1": () => metal(0.1, { envMap: round }),
    "metal .35": () => metal(0.35, { envMap: round }),
    "metal .6": () => metal(0.6, { envMap: cube }),
    "metal 1": () => metal(1, { envMap: cube }),
    "paint .1": () => paint(0.1, { envMap: cube }),
    "paint 1": () => paint(1, { envMap: round }),
    "lacquer": () => paint(0.8, { color: 0x802020, clearcoat: 1, clearcoatRoughness: 0.1, envMap: cube }),
    "rough lacquer": () => paint(0.4, { color: 0x802020, clearcoat: 1, clearcoatRoughness: 0.9, envMap: cube }),
    "glass": () => paint(0.1, { color: 0x4080c0, transparent: true, opacity: 0.4, envMap: cube }),
    "cloth": () => paint(1, { color: 0x202020, sheen: 1, sheenColor: 0xffc0a0, sheenRoughness: 0.5, envMap: round }),
    "strong": () => metal(0.3, { color: 0x606060, envMap: cube, envMapIntensity: 3 }),
    "turned": () => change(metal(0.2, { envMap: round }), m => m.envMapRotation.set(0.4, 1.5, 0)),
    "prepared": () => metal(0.3, { envMap: made }),
    "retroreflective": () => metal(0.3, { envMap: cube, retroreflectivity: 1 }),
    "texture node": () => change(metal(0.3, {}), m => { m.envNode = texture(round); }),
    "cube node": () => change(paint(0.3, {}), m => { m.envNode = cubeTexture(cube); }),
    "filtered node": () => change(metal(0.6, {}), m => { m.envNode = pmremTexture(round); }),
    "computed node": () => change(paint(1, {}), m => { m.envNode = vec3(0.2, 0.4, 0.1).mul(normalWorld.y.mul(0.5).add(0.5)); }),
    "basic glow": () => new T.MeshBasicMaterial({ color: 0x202020, envMap: cube, combine: T.AddOperation, transparent: true, opacity: 0.5 }),
    "basic": () => new T.MeshBasicMaterial({ color: 0xffc080, envMap: cube, specularMap: stripes }),
    "basic mix": () => new T.MeshBasicMaterial({ color: 0x4060ff, envMap: round, combine: T.MixOperation, reflectivity: 0.6 }),
    "basic glass": () => new T.MeshBasicMaterial({ envMap: box(T.CubeRefractionMapping), refractionRatio: 0.8 }),
    "basic turned": () => change(new T.MeshBasicMaterial({ envMap: cube }), m => m.envMapRotation.set(0, 1.5, 0)),
    "basic node": () => change(new T.MeshBasicNodeMaterial({ color: 0xffffff }), m => { m.envNode = texture(round); }),
    "lambert": () => new T.MeshLambertMaterial({ envMap: cube, reflectivity: 0.7 }),
    "lambert mix": () => new T.MeshLambertMaterial({ color: 0xff4040, envMap: round, combine: T.MixOperation, reflectivity: 0.5 }),
    "phong": () => new T.MeshPhongMaterial({ color: 0x808080, specular: 0, envMap: cube, specularMap: stripes }),
    "phong add": () => new T.MeshPhongMaterial({ color: 0x404040, specular: 0, envMap: cube, combine: T.AddOperation, reflectivity: 0.5 }),
    "phong glass": () => new T.MeshPhongMaterial({ color: 0x808080, specular: 0, envMap: panorama(T.EquirectangularRefractionMapping), combine: T.MixOperation, reflectivity: 0.8, refractionRatio: 0.9 }),
  };
  const names = Object.keys(kinds), columns = 6, lines = Math.ceil(names.length / columns), size = 80;
  const width = columns * size, height = lines * size;
  const camera = new T.OrthographicCamera(-columns / 2, columns / 2, lines / 2, -lines / 2, 0.1, 30);
  const scene = new T.Scene(), ball = new T.SphereGeometry(0.46, 64, 32);
  names.forEach((name, i) => {
    const mesh = new T.Mesh(ball, kinds[name]!());
    mesh.position.set(i % columns - (columns - 1) / 2, (lines - 1) / 2 - Math.floor(i / columns), 4);
    scene.add(mesh);
    if (!(mesh.material as T.Material).transparent) return;
    // The rays that miss find the ambient light, which no camera sees.
    const back = new T.Mesh(new T.CircleGeometry(0.5, 32), new T.MeshBasicMaterial({ color: 0 }));
    back.position.set(mesh.position.x, mesh.position.y, 4.6);
    back.rotation.y = Math.PI;
    scene.add(back);
  });
  scene.add(new T.AmbientLight(0xffffff, 0.3), new T.HemisphereLight(0x80a0ff, 0x402010, 0.5));
  const mirror = new T.Mesh(new T.PlaneGeometry(40, 40), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  const target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const read = async () => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array, stride = pixels.length / height / 4;
    return (x: number, y: number, k: number) => T.DataUtils.fromHalfFloat(pixels[(y * stride + x) * 4 + k]!);
  };
  // Seen through the mirror and from behind it. The two pictures are each other's mirror image.
  const views: { how: string; reflected: Awaited<ReturnType<typeof read>>; drawn: Awaited<ReturnType<typeof read>> }[] = [], wrong: string[] = [];
  for (const radianceCache of [true, false]) {
    const pass = createHybridPass(renderer, { radianceCache, shadows: false, aoSamples: 0, diffuseSamples: 1, reflectionSamples: 1,
      denoiser: "temporal", upscaler: "off", rayScale: 1, diagnostics: true });
    const look = async (through: boolean) => {
      if (through) scene.add(mirror); else scene.remove(mirror);
      camera.position.z = through ? 2 : -2;
      camera.rotation.y = through ? 0 : Math.PI;
      for (let i = 0; i < 50; i++) {
        await next();
        renderer.setRenderTarget(target);
        pass.render(scene, camera);
        renderer.setRenderTarget(null);
        check(pass.stats.active, "tracing inactive " + pass.stats.rasterReason);
      }
      const missing = pass.diagnostics!.draws.flatMap(({ issues }) => issues.filter(({ reason }) => reason !== "blend"));
      check(!missing.length && !pass.stats.fallbackMaterials, "something of a material is left out " + JSON.stringify(missing));
      return read();
    };
    views.push({ how: radianceCache ? "with the cache" : "without a cache", reflected: await look(true), drawn: await look(false) });
    pass.dispose();
  }
  names.forEach((name, i) => {
    const left = (i % columns + 0.5) * size, top = (Math.floor(i / columns) + 0.5) * size, radius = 0.4 * size;
    const shares = views.map(({ how, reflected, drawn }) => {
      let bright = 0, light = 0, off = 0;
      for (let y = Math.ceil(top - radius); y < top + radius; y++) for (let x = Math.ceil(left - radius); x < left + radius; x++) {
        if ((x + 0.5 - left) ** 2 + (y + 0.5 - top) ** 2 > radius ** 2) continue;
        for (let k = 0; k < 3; k++) {
          const a = drawn(width - 1 - x, y, k), b = reflected(x, y, k);
          bright += a;
          light += b;
          off += Math.abs(a - b);
        }
      }
      // The cells of the cache only know the diffuse light on a ball coarsely.
      const spread = /lambert|phong/.test(name) ? 0.09 : 0.06;
      if (!(Math.abs(light - bright) <= spread * bright && off <= 1.5 * spread * bright)) wrong.push(`${name} ${how}`);
      return `${(100 * light / bright).toFixed(1)}% off by ${(100 * off / bright).toFixed(1)}%`;
    });
    console.log("own environment", name.padEnd(16), shares.join(" | "));
  });
  check(!wrong.length, "different in the mirror: " + wrong.join(", "));
  console.log("own environment checks passed");
  __native.sys.exit(0);
}

main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
