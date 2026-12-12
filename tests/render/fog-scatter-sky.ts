// Fog lit before the sky and before a wall: uniform fog (0.02 / m, scattering, isotropic) under a sun of 4 lux
// straight overhead, a black sky, and over the left half of the view a white Lambertian wall 30 m away that the sun
// does not light (it shines along the wall). What the camera sees is the fog's light alone: before the sky
// 4 / (4 pi) = 0.3183 nits (all the way out), before the wall that times 1 - e^(-0.02 d), d the way to the wall
// along the pixel's ray. The fog's light is the air's: it does not ask what lies behind it.
import { DirectionalLight, ExponentialHeightFog, Mesh, PlaneGeometry, type Object3D } from "@threert/scene";
import { camera, lambert, result, sceneWithSky, type Region, type TestMeta } from "./lib.ts";

/** The fog's light before the sky, nits. */
export const SKY = 4 / (4 * Math.PI);
export const WALL = 30;

/** The mean over a region of the view (30 degrees high, 16 : 9) of the fog's light before a wall `WALL` m down the
 *  camera's axis, as a share of its light before the sky. */
export function beforeWall([u0, v0, u1, v1]: Region): number {
  const ty = Math.tan((15 * Math.PI) / 180), tx = (ty * 16) / 9, n = 64;
  let s = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const x = (2 * (u0 + ((i + 0.5) / n) * (u1 - u0)) - 1) * tx, y = (1 - 2 * (v0 + ((j + 0.5) / n) * (v1 - v0))) * ty;
    s += 1 - Math.exp(-0.02 * WALL * Math.hypot(1, x, y));
  }
  return s / (n * n);
}

const A: Region = [0.15, 0.4, 0.35, 0.6];

export const test: TestMeta = {
  id: "fog/scatter-sky", features: ["fog", "directional-light"], reference: "analytic", temporal: false,
  metric: { kind: "ratio", a: A, b: [0.65, 0.4, 0.85, 0.6], expected: beforeWall(A), tolerance: 0.015 },
  spp: 256,
  note: "the wall's edge over the camera's axis",
};

/** The scene with `walls` 30 m away (each lit by nothing: the sun shines along them). */
export function fogBefore(walls: Object3D[]) {
  const scene = sceneWithSky(0);
  const fog = new ExponentialHeightFog(0.02, 0, 0x000000).setVolumetric(1, 0);
  fog.height = -1000;
  scene.fog = fog;
  // (4 lux: the fog's sample stays under the kernel's clamp on it.)
  const sun = new DirectionalLight(0xffffff, 4);
  sun.position.set(0, 1, 0);
  return result(scene, camera(scene, [0, 0, 0], [0, 0, -1]), [sun, ...walls]);
}

export default function () {
  const wall = new Mesh(new PlaneGeometry(100, 200), lambert(1, "wall"));
  wall.name = "wall";
  wall.position.set(-50, 0, -WALL);
  return fogBefore([wall]);
}
