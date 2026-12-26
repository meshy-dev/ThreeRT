// A street of forty lamps, each with a card of its own in front of it. Every pixel has slots for the few that reach it, so
// all of them have their shadow, and keep its history while the camera walks past.
import * as T from "three/webgpu";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
type Options = NonNullable<Parameters<typeof createHybridPass>[1]>;
type Lamp = T.PointLight | T.SpotLight | T.DirectionalLight;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const failures: string[] = [];
function check(ok: boolean, what: string) {
  console.log("lamps", ok ? "ok" : "WRONG", what);
  if (!ok) failures.push(what);
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  // Forty pixels for each unit of the wall, so that a step can be a whole number of pixels.
  const width = 256, height = 160, unit = 40, target = new T.RenderTarget(width, height, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(width, height) });
  const camera = new T.OrthographicCamera(-width / unit / 2, width / unit / 2, height / unit / 2, -height / unit / 2, 0.1, 20);
  camera.position.z = 0.7;
  const matte = new T.MeshStandardMaterial({ roughness: 1 });
  const card = (scene: T.Scene, x: number, y: number, z: number, size: number) => {
    const mesh = new T.Mesh(new T.BoxGeometry(size, size, 0.02), matte);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    scene.add(mesh);
  };
  const wall = (scene: T.Scene) => {
    const mesh = new T.Mesh(new T.PlaneGeometry(60, 20), matte);
    mesh.receiveShadow = true;
    scene.add(mesh);
    // Without anything that casts a shadow there is nothing to trace.
    card(scene, 0, -9, 1, 0.1);
  };
  const add = <L extends Lamp>(scene: T.Scene, lamp: L, x: number, y: number, z: number) => {
    lamp.position.set(x, y, z);
    if (!(lamp instanceof T.PointLight)) { lamp.target.position.set(x, y, 0); scene.add(lamp.target); }
    lamp.castShadow = true;
    scene.add(lamp);
    return lamp;
  };
  const hard: Options = { shadows: true, denoiser: "off", upscaler: "off", rayScale: 1, aoSamples: 0, shadowSamples: 1, lightRadius: 0 };
  const read = async () => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height) as Uint16Array, stride = pixels.length / height;
    return Float32Array.from({ length: 3 * width * height }, (_, i) => {
      const pixel = Math.floor(i / 3);
      return T.DataUtils.fromHalfFloat(pixels[Math.floor(pixel / width) * stride + 4 * (pixel % width) + i % 3]!);
    });
  };
  const rms = (a: Float32Array, b: Float32Array) => {
    // The left part has been in the picture all the time.
    let sum = 0, count = 0;
    for (let i = 0; i < a.length; i++) if (Math.floor(i / 3) % width < width - 100) { sum += (a[i]! - b[i]!) ** 2; count++; }
    return Math.sqrt(sum / count);
  };
  const start = (options: Options) => {
    const pass = createHybridPass(renderer, options);
    return { pass, draw: async (scene: T.Scene, frames = 1, step = 0) => {
      renderer.setRenderTarget(target);
      for (let i = 0; i < frames; i++) {
        await next();
        camera.position.x += step / unit;
        pass.render(scene, camera);
        if (!pass.stats.active) throw Error("not traced " + JSON.stringify(pass.stats));
      }
      const pixels = await read();
      renderer.setRenderTarget(null);
      return pixels;
    } };
  };

  const street = new T.Scene(), lamps: Lamp[] = [];
  wall(street);
  for (let i = 0; i < 40; i++) {
    const x = 0.6 * (i - 20), y = i % 2 ? 0.8 : -0.8, lamp = i === 11 ? new T.DirectionalLight(0xffffff, 0.3)
      : i % 3 === 1 ? new T.SpotLight(0xffffff, 3, 2, 1, 0.5) : new T.PointLight(0xffffff, 2, 2);
    lamp.color.setHSL(i * 0.381966 % 1, 0.7, 0.5);
    lamps.push(add(street, lamp, x, y, 1.2));
    if (i !== 11) card(street, x + 0.1, y, 0.75, 0.25);
  }
  const show = (shown: (lamp: Lamp, i: number) => boolean) => { for (const [i, lamp] of lamps.entries()) lamp.visible = shown(lamp, i); };

  // Up to three lights have a channel each in the whole picture. So the picture of all is the sum of those with three.
  {
    const few = start(hard), sum = new Float32Array(3 * width * height);
    camera.position.x = 0;
    for (let first = 0; first < lamps.length; first += 3) {
      show((_, i) => i >= first && i < first + 3);
      const part = await few.draw(street);
      for (let i = 0; i < sum.length; i++) sum[i]! += part[i]!;
    }
    few.pass.dispose();
    show(() => true);
    const many = start(hard), all = await many.draw(street);
    check(many.pass.stats.lights === 40, "traced lights " + many.pass.stats.lights);
    const wrong = all.reduce((n, v, i) => n + Number(Math.abs(v - sum[i]!) > 0.01 * sum[i]! + 1e-3), 0);
    check(wrong === 0 && all.some(v => v > 0.1), "forty lamps are the sum of those one by one, different values " + wrong);
    // Some go out and come back, in another order.
    show((_, i) => i % 4 !== 1);
    await many.draw(street);
    show(() => true);
    const back = await many.draw(street), changed = back.reduce((n, v, i) => n + Number(Math.abs(v - all[i]!) > 0.01 * v + 1e-3), 0);
    check(changed === 0, "after some were gone, different values " + changed);
    many.pass.dispose();
  }

  // Hard shadows have no noise, so a walk by whole pixels ends in the picture of a camera that has always been there.
  for (const raySampling of ["sobol", "adaptive"] as const) {
    const options: Options = { ...hard, denoiser: "temporal", raySampling }, walk = start(options), rest = start(options);
    camera.position.x = -3;
    const walked = await walk.draw(street, 40, 3);
    check(walk.pass.stats.historyFrames > 8, raySampling + " history " + walk.pass.stats.historyFrames);
    const still = await rest.draw(street, 2);
    for (const { pass } of [walk, rest]) pass.dispose();
    const wrong = walked.reduce((n, v, i) => n + Number(Math.abs(v - still[i]!) > 0.02 * still[i]! + 2e-3), 0);
    // The steps are not exact to the last bit, and an edge can fall on the next pixel.
    check(wrong < 1e-3 * still.length, raySampling + " walk past hard shadows, different values " + wrong);
  }

  // Large lamps and a single ray leave noise, which the history and the neighbours take away. They must do so though a
  // neighbour has other lamps in its slots, on a walk, and while a lamp comes and goes that moves the others on by a slot.
  {
    const soft: Options = { ...hard, lightRadius: 0.12, raySampling: "sobol", denoiser: "temporal" }, end = 1, home = lamps[0]!.position.toArray();
    const take = async (options: Options, frames: number, step = 0, jumps = false) => {
      const one = start(options);
      camera.position.x = end - frames * step / unit;
      if (jumps) for (let i = 0; i < frames - 1; i++) {
        lamps[0]!.position.set(i % 2 ? 40 : end, 0, 1.2);
        await one.draw(street);
      }
      lamps[0]!.position.set(...home);
      const pixels = await one.draw(street, jumps ? 1 : frames, step);
      one.pass.dispose();
      return pixels;
    };
    const clean = await take({ ...soft, denoiser: "off", shadowSamples: 64 }, 1);
    const noisy = rms(await take({ ...soft, denoiser: "off" }, 1), clean);
    const still = rms(await take(soft, 32), clean), walking = rms(await take(soft, 32, 3), clean), jumping = rms(await take(soft, 32, 0, true), clean);
    check(still < 0.1 * noisy && Math.max(walking, jumping) < 1.25 * still, "noise of one frame " + noisy.toFixed(4) + ", at rest " + still.toFixed(4)
      + ", on a walk " + walking.toFixed(4) + ", beside a lamp that jumps " + jumping.toFixed(4));
  }

  // The occlusion belongs to no lamp. It stays the same around lamps too weak to see, whose light ends all over the wall.
  for (const rayScale of [1, 0.5] as const) {
    const creases = async (lit: boolean) => {
      const scene = new T.Scene();
      wall(scene);
      scene.add(new T.AmbientLight(0xffffff, 1));
      for (let i = 0; i < 24; i++) {
        const x = 0.8 * (i % 8 - 3.5), y = 1.2 * (Math.floor(i / 8) - 1);
        const block = new T.Mesh(new T.BoxGeometry(0.3, 0.6, 0.4), matte);
        block.position.set(x, y, 0.2);
        scene.add(block);
        if (lit) add(scene, new T.PointLight(0xffffff, 1e-7, 0.3), x + 0.4, y + 0.3, 0.1);
      }
      camera.position.x = -0.6;
      const { pass, draw } = start({ shadows: true, denoiser: "temporal", upscaler: "off", rayScale, aoSamples: 8, aoRadius: 0.5, shadowSamples: 1, lightRadius: 0 });
      const pixels = await draw(scene, 16, 3);
      pass.dispose();
      return pixels;
    };
    const plain = await creases(false), lit = await creases(true), open = plain.reduce((a, v) => Math.max(a, v), 0);
    const dark = rms(plain, plain.map(() => open)), off = rms(lit, plain);
    check(dark > 0.01 * open && off < 0.02 * dark, "rays " + rayScale + ": occlusion of " + dark.toFixed(4) + " changes by " + off.toFixed(5) + " around weak lamps");
  }

  // More lamps than slots at one place, all behind the same card, and a strong one behind the wall. Those that give the
  // least light have no shadow.
  for (const maxShadowLights of [1, 4, 7, 11]) {
    const scene = new T.Scene(), center = 3 * (Math.floor(height / 2) * width + width / 2);
    wall(scene);
    camera.position.x = 0;
    for (let i = 0; i < 9; i++) add(scene, new T.PointLight(0xffffff, 1 + (i * 5 % 9), 6), 0.3 * Math.cos(i * 0.7), 0.3 * Math.sin(i * 0.7), 3);
    add(scene, new T.PointLight(0xffffff, 100, 6), 0, 0, -0.5);
    const near = start({ ...hard, maxShadowLights }), open = (await near.draw(scene))[center]!;
    card(scene, 0, 0, 1, 1);
    const left = (await near.draw(scene))[center]! / open, weak = Math.max(0, 9 - maxShadowLights), expected = weak * (weak + 1) / 90;
    near.pass.dispose();
    check(Math.abs(left - expected) < 0.01, maxShadowLights + " slots for nine lamps leave " + left.toFixed(3) + " of the light, expected " + expected.toFixed(3));
  }
  if (failures.length) throw Error(failures.length + " lamp checks failed");
  console.log("many lamps checks passed");
  __native.sys.exit(0);
}
main().catch(e => { console.error(String(e), e.stack); __native.sys.exit(1); });
