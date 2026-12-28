// Sprites that share a place, or at least a plane: a core and its halo, a bar and its background. Reflections must show
// each of them, and in the order in which three.js draws them, whether the mirror shows the side that the camera sees or
// the other one.
import * as T from "three/webgpu";
import { userData, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

const glow = { blending: T.AdditiveBlending }, glass = { opacity: 0.5 };
const sprite = (parameters: T.SpriteMaterialParameters, size = 1, order = 0) => {
  const o = new T.Sprite(new T.SpriteMaterial({ depthWrite: false, ...parameters }));
  o.scale.setScalar(size);
  o.renderOrder = order;
  return o;
};
const emitter = (count: number, parameters: T.SpriteMaterialParameters) => {
  const o = new T.Sprite(new T.SpriteNodeMaterial({ depthWrite: false, ...parameters }) as unknown as T.SpriteMaterial);
  o.count = count;
  return o;
};
/** Its color asks for the sprite, so that it cannot share a batch. */
const apart = (order: number) => {
  const material = new T.SpriteNodeMaterial({ ...glass, depthWrite: false }), o = new T.Sprite(material as unknown as T.SpriteMaterial);
  material.colorNode = vec3(0, userData("green", "float") as unknown as T.Node<"float">, 0);
  o.userData.green = 0.8;
  o.renderOrder = order;
  return o;
};
const stacks: Record<string, () => T.Sprite[]> = {
  "a glow": () => [sprite({ ...glow, color: 0x804020 })],
  "a core and its halo": () => [sprite({ ...glow, color: 0x804020 }), sprite({ ...glow, color: 0x204080 }, 0.8)],
  "eight alike": () => {
    const one = sprite({ ...glow, color: 0x403010 });
    return Array.from({ length: 8 }, () => one.clone());
  },
  "an emitter": () => [emitter(8, { ...glow, color: 0x103040 })],
  "two emitters": () => [emitter(3, { ...glow, color: 0x103040 }), emitter(4, { ...glow, color: 0x402010 })],
  "one beside the other": () => {
    const all = [sprite({ ...glow, color: 0x804020 }), sprite({ ...glow, color: 0x204080 })];
    all.forEach((o, i) => o.position.x = i * 0.5 - 0.25);
    return all;
  },
  "red under blue": () => [sprite({ ...glass, color: 0xff0000 }), sprite({ ...glass, color: 0x0000ff }, 0.9)],
  "red over blue": () => [sprite({ ...glass, color: 0xff0000 }, 1, 1), sprite({ ...glass, color: 0x0000ff }, 0.9)],
  "a bar on its background": () => [sprite({ color: 0x202020 }), sprite({ color: 0x20c040 }, 0.8)],
  "a bar behind it": () => [sprite({ color: 0x202020 }, 1, 1), sprite({ color: 0x20c040 }, 0.8)],
  "a glow on glass": () => [sprite({ ...glass, color: 0x4060ff }), sprite({ ...glow, color: 0x804020 })],
  "a glow under glass": () => [sprite({ ...glass, color: 0x4060ff }, 1, 1), sprite({ ...glow, color: 0x804020 })],
  "one of its own over another": () => [sprite({ ...glass, color: 0xff0000 }), apart(0)],
  "one of its own under another": () => [sprite({ ...glass, color: 0xff0000 }), apart(-1)],
};

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const n = 384, target = new T.RenderTarget(n, n, { type: T.HalfFloatType, depthTexture: new T.DepthTexture(n, n) });
  const mirror = new T.Mesh(new T.PlaneGeometry(20, 20), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 }));
  const names = Object.keys(stacks), scene = new T.Scene(), group = new T.Group(), camera = new T.PerspectiveCamera(50, 1, 0.1, 100);
  scene.background = new T.Color(0);
  scene.add(group);
  const place = (i: number) => new T.Vector3(i % 3 * 1.4 - 1.4, Math.floor(i / 3) * 1.4 - 2.8, 5);
  names.forEach((name, i) => {
    for (const o of stacks[name]!()) {
      o.position.add(place(i));
      group.add(o);
    }
  });

  /** The color in the middle of each stack, where the camera sees it itself or in the mirror. */
  const read = async (mirrored: boolean) => {
    const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, n, n) as Uint16Array, stride = pixels.length / n / 4;
    return names.map((_, i) => {
      const at = place(i);
      if (mirrored) at.z *= -1;
      at.project(camera);
      const x = Math.round((at.x * 0.5 + 0.5) * n), y = Math.round((0.5 - at.y * 0.5) * n);
      return [0, 1, 2].map(c => {
        const values: number[] = [];
        for (let v = -6; v <= 6; v++) for (let u = -6; u <= 6; u++) values.push(T.DataUtils.fromHalfFloat(pixels[((y + v) * stride + x + u) * 4 + c]!));
        return values.sort((a, b) => a - b)[values.length >> 1]!;
      });
    });
  };
  const failures: string[] = [], pass = createHybridPass(renderer, { shadows: false, aoSamples: 0, reflectionSamples: 1, reflectionMode: "hardware",
    maxTransparentLayers: 8, denoiser: "off", upscaler: "off", renderScale: 1, rayScale: 1 });
  camera.position.z = -4;
  camera.lookAt(0, 0, 5);
  renderer.setRenderTarget(target);
  await next();
  renderer.render(scene, camera);
  const drawn = await read(false);
  scene.add(mirror);
  // Behind the camera the sprites turn the same side to it and to the mirror. Between the two the mirror shows the other one.
  for (const [side, x, z] of [["same side", 0, 4], ["other side", 4, 10]] as const) {
    camera.position.set(x, 0, z);
    camera.lookAt(0, 0, -5);
    for (let i = 0; i < 3; i++) {
      await next();
      pass.render(scene, camera);
    }
    if (!pass.stats.active || pass.stats.skippedMeshes) failures.push(`no rays: ${pass.stats.rasterReason} ${pass.stats.skippedMeshes}`);
    (await read(true)).forEach((seen, i) => {
      const off = Math.max(...seen.map((v, c) => Math.abs(v - drawn[i]![c]!))), wrong = off > 0.01, text = (v: number[]) => v.map(x => x.toFixed(3)).join(" ");
      console.log("same place", side, names[i]!.padEnd(28), text(drawn[i]!), "|", text(seen), wrong ? "WRONG" : "");
      if (wrong) failures.push(`${names[i]}, ${side}: off by ${off.toFixed(3)}`);
    });
  }
  if (failures.length) throw new Error(failures.length + " wrong: " + failures.join("; "));
  console.log("same place checks passed");
  __native.sys.exit(0);
}
main().catch(error => {
  console.error(String(error));
  __native.sys.exit(1);
});
