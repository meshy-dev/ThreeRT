// A mirror must show a surface as the eye would see it. The path of a mirror
// often ends there, so this checks the light a surface takes at the end of a
// path: no layer of a material may miss it or receive it twice.
import * as T from "three/webgpu";
import type { HybridOptions } from "@threert/three/hybrid";
import { furnace, level, start, uniformSky } from "./furnace.ts";

start(async () => {
  const { camera, draw, check, world, both, lobes, materials, failures, finish } = await furnace();
  // A mirror shows the same materials on a panel behind the camera. The path
  // ends there unless it may bounce on, and the light must be the same.
  const mirrored = (scene: T.Scene, material: T.Material) => {
    material.side = T.DoubleSide;
    const panel = new T.Mesh(new T.PlaneGeometry(400, 400), material);
    panel.position.z = 10;
    scene.add(panel, new T.Mesh(new T.SphereGeometry(0.8, 64, 32), materials.mirror!()));
    return scene;
  };
  const seen: Record<string, () => T.Material> = {
    ...materials,
    sheen: () => new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 1, sheen: 1, sheenColor: new T.Color(1, 1, 1), sheenRoughness: 0.5 }),
    glass: () => new T.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0, transmission: 1, ior: 1.5 }),
    tinted: () => new T.MeshStandardMaterial({ color: 0xffffff, roughness: 1, transparent: true, opacity: 0.5 }),
  };
  for (const [name, make] of Object.entries(seen)) for (const source of ["environment", "ambient"]) for (const lobe of ["both", "bounces"]) {
    check([name, source, lobe].join(" "), await draw(mirrored(world(source), make()), lobes[lobe]!), level, 0.04);
  }

  // A flat mirror shows what an eye behind it would see, under a lamp too.
  const lamps: Record<string, () => T.Light> = {
    sun: () => { const sun = new T.DirectionalLight(0xffffff, 1); sun.position.set(2, 3, -4); return sun; },
    head: () => { const sun = new T.DirectionalLight(0xffffff, 1); sun.position.set(0, 0, -1); return sun; },
  };
  for (const [name, make] of Object.entries(seen)) for (const [lamp, light] of Object.entries(lamps)) {
    if (name === "glass" || name === "tinted" || name === "mirror") continue;
    const values: number[] = [];
    for (const flat of [false, true]) {
      const scene = new T.Scene();
      const material = make();
      material.side = T.DoubleSide;
      const panel = new T.Mesh(new T.PlaneGeometry(400, 400), material);
      panel.position.z = 10;
      panel.rotation.set(0.3, 0.4, 0);
      scene.add(panel, light());
      if (flat) scene.add(new T.Mesh(new T.PlaneGeometry(20, 20), materials.mirror!()));
      camera.position.z = flat ? 4 : -4;
      camera.rotation.y = flat ? 0 : Math.PI;
      values.push(await draw(scene, both));
    }
    camera.position.z = 4;
    camera.rotation.y = 0;
    // Three reads its reflectance from 16 x 16 texels, 7% off at the rough end.
    check(["lamp", name, lamp].join(" "), values[1]!, values[0]!, name.startsWith("ma") && name.endsWith("metal") ? 0.09 : 0.03);
  }

  // The end of a path must read a lopsided sky the way a ray does.
  const directions: [number, number, number][] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const lit = (d: T.Vector3) => 0.1 + Math.max(0, d.dot(new T.Vector3(0.48, 0.6, 0.64))) ** 2;
  const lopsided = (cube: boolean) => {
    const size = 32, d = new T.Vector3();
    let sky: T.DataTexture | T.CubeTexture;
    if (cube) {
      const faces = directions.map((_, face) => {
        const data = new Float32Array(size * size * 4).fill(1);
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
          const u = (x + 0.5) / size * 2 - 1, v = 1 - (y + 0.5) / size * 2;
          d.fromArray([[1, v, -u], [-1, v, u], [u, 1, -v], [u, -1, v], [u, v, 1], [-u, v, -1]][face]!).normalize();
          // Cube maps are seen from outside, so Three flips x.
          d.x = -d.x;
          data.fill(lit(d), (y * size + x) * 4, (y * size + x) * 4 + 3);
        }
        const texture = new T.DataTexture(data, size, size, T.RGBAFormat, T.FloatType);
        texture.needsUpdate = true;
        return texture;
      });
      sky = new T.CubeTexture(faces as unknown as HTMLImageElement[], T.CubeReflectionMapping);
      sky.format = T.RGBAFormat;
      sky.type = T.FloatType;
      sky.generateMipmaps = false;
    } else {
      const data = new Float32Array(2 * size * size * 4).fill(1);
      for (let y = 0; y < size; y++) for (let x = 0; x < 2 * size; x++) {
        const at = ((x + 0.5) / (2 * size) - 0.5) * 2 * Math.PI, up = ((y + 0.5) / size - 0.5) * Math.PI;
        d.set(Math.cos(up) * Math.cos(at), Math.sin(up), Math.cos(up) * Math.sin(at));
        data.fill(lit(d), (y * 2 * size + x) * 4, (y * 2 * size + x) * 4 + 3);
      }
      sky = new T.DataTexture(data, 2 * size, size, T.RGBAFormat, T.FloatType);
      sky.mapping = T.EquirectangularReflectionMapping;
    }
    sky.minFilter = sky.magFilter = T.LinearFilter;
    sky.needsUpdate = true;
    return sky;
  };
  for (const cube of [false, true]) for (const name of ["matte", "metal", "coated"]) for (const turn of [0, 2]) {
    const values: number[] = [];
    for (const lobe of ["bounces", "both"]) {
      const scene = new T.Scene();
      scene.environment = lopsided(cube);
      scene.environmentIntensity = level;
      scene.environmentRotation.set(0.3 * turn, 0.7 * turn, 0);
      scene.userData.threeRTEnvironmentGradient = { horizon: new T.Color(0.5, 0.5, 0.5), falloff: 3 };
      const panel = mirrored(scene, materials[name]!()).children[0]!;
      panel.rotation.set(0.5, 0.6, 0);
      values.push(await draw(scene, lobes[lobe]!));
    }
    // The panel faces away from the glow. Measure against the whole sky.
    check(["lopsided", cube ? "cube" : "map", name, turn].join(" "), values[1]!, values[0]!, 0.04 * level / values[0]!);
  }

  // A mirror ball in a room under a bright sky. No light gets through the walls.
  const inside = async (open: boolean, options: HybridOptions) => {
    const scene = new T.Scene();
    scene.environment = uniformSky();
    const wall = new T.MeshStandardMaterial({ roughness: 0.6 });
    const add = (w: number, h: number, d: number, x: number, y: number, z: number) => {
      const box = new T.Mesh(new T.BoxGeometry(w, h, d), wall);
      box.position.set(x, y, z);
      scene.add(box);
    };
    add(1, 8, 14, -3, 0, 0);
    if (!open) add(1, 8, 14, 3, 0, 0);
    for (const side of [-1, 1]) {
      add(8, 1, 14, 0, 3 * side, 0);
      add(8, 8, 1, 0, 0, 6 * side);
    }
    scene.add(new T.Mesh(new T.SphereGeometry(1, 48, 32), new T.MeshStandardMaterial({ metalness: 1, roughness: 0 })));
    return draw(scene, options);
  };
  for (const [name, options] of Object.entries(lobes)) {
    // Without reflected rays the ball shows Three's own environment.
    if (!options.reflectionSamples) continue;
    const [closed, open] = [await inside(false, options), await inside(true, options)];
    console.log("furnace room", name, "closed", closed.toFixed(4), "open", open.toFixed(4));
    if (closed > 1e-4) failures.push("room " + name + " leaks " + closed);
    if (open < 0.1) failures.push("room " + name + " open " + open);
  }

  finish("mirrored light");
});
