// Translucency pass, particles thinner than a pixel: a lattice of streaks 6 mm wide and half a metre long, ten metres
// from the camera, where a pixel is 6 cm: a tenth of a pixel wide and eight long, each emitting 100 nits
// (200 at its middle, none at its edges). They cover
// 1.18 nits' worth of the region (the sum of what each has in it). Offline the pass has many rays a pixel, each of
// which finds a streak or misses it: the streaks are drawn as they are. (Live: translucent-thin-live.ts.)
import { BoxGeometry, MaterialFunction, Mesh, MeshStandardMaterial, ParticleFunction, Particles } from "@threert/scene";
import { camera, result, sceneWithSky, type Region, type TestMeta } from "./lib.ts";

export const REGION: Region = [0.2, 0.2, 0.8, 0.8];

export const test: TestMeta = {
  id: "translucent/thin", features: ["particles", "translucency", "footprint"], reference: "analytic", temporal: false,
  metric: { kind: "radiance", region: REGION, expected: 1.18, tolerance: 0.04 }, spp: 256,
  note: "100 nits x the streaks' area in the region (each 6 mm x 0.5 m, one to 0.258 m2) / the region's: 1.18 nits",
};

const STREAKS = new ParticleFunction("test_tlthin", {
  code: `
    let col = f32(i.index % 41u);
    let row = f32(i.index / 41u);
    o.center = vec3<f32>((col - 20.0) * 0.35 + row * 0.13, (row - 5.0) * 0.8 + col * 0.17 - 3.4, 0.0);
    o.u = vec3<f32>(0.003, 0.0, 0.0);
    o.v = vec3<f32>(0.0, 0.25, 0.0);`,
});

// (A streak's profile across it, as the library's rain has: a material takes it over the pixel's footprint, where a
// pixel as wide as the drawn quad shows its mean.)
const GLOW = new MaterialFunction("test_tlthin_glow", {
  code: `
    let across = mix(0.5, clamp(1.0 - abs(i.uv.x - 0.5) * 2.0, 0.0, 1.0), detail_kept(pixel_footprint(i).major * exp2(i.uvd), 1.0));
    o.base = vec3<f32>(0.0);
    o.emissive = vec3<f32>(200.0);
    o.opacity = across;`,
});

export function streaks() {
  const scene = sceneWithSky(0);
  const wall = new Mesh(new BoxGeometry(40, 40, 0.1), new MeshStandardMaterial({ name: "wall", color: 0x000000 }));
  wall.position.set(0, 0, -1);
  const mat = new MeshStandardMaterial({ name: "tl", transparent: true });
  mat.shader = GLOW.with({});
  return result(scene, camera(scene, [0, 0, 10], [0, 0, 0]), [wall, new Particles({ count: 451, emitter: STREAKS.with({}), material: mat })]);
}

export default function () {
  return streaks();
}
