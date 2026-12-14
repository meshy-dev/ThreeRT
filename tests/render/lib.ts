// Shared pieces of the atomic rendering tests (tools/test-render.ts runs them; see docs/ROADMAP.md § 3).
//
// A test module exports `test` (metadata + the metric) and a default scene builder. Metrics read the renderer's linear
// HDR radiance (nits, before exposure / post) over regions of the image given as [u0, v0, u1, v1] in 0..1 (v down).
import { Color, Mesh, MeshPhysicalMaterial, PerspectiveCamera, PlaneGeometry, Scene, SkyColor, type MeshStandardMaterial, type Object3D } from "@threert/scene";

export type Region = [number, number, number, number];
export type Metric =
  /** Mean luminance (or RGB) of a region equals `expected` within a relative `tolerance`. */
  | { kind: "radiance"; region: Region; expected: number | [number, number, number]; tolerance: number }
  /** mean(region a) / mean(region b) equals `expected` within an absolute `tolerance`. */
  | { kind: "ratio"; a: Region; b: Region; expected: number; tolerance: number }
  /** The exposure the image was shown at (auto exposure: its converged / adapted value), EV100, within `tolerance` EV. */
  | { kind: "exposure"; expected: number; tolerance: number };

export interface TestMeta {
  id: string;
  features: string[];
  /** Where the expected value comes from: physics (analytic), a converged render, UE. */
  reference: "analytic" | "converged" | "ue";
  metric: Metric;
  temporal: boolean;
  /** Samples per pixel (default 64; noise must stay well inside the tolerance). */
  spp?: number;
  /** Render with the real-time renderer for this many frames (radiance cache, temporal passes) instead. */
  live?: number;
  /** A live test's render scale (default 1: the traced grid is the output's) and its reconstruction method
   *  (default `builtin`; docs/RUNTIME.md "Live rendering settings"). */
  scale?: number;
  reconstruction?: string;
  /** A live test's approximations (`APPROX` bits; default all of them: the live view as it ships). */
  approx?: number;
  /** Scene time, s (animated materials; default 0). */
  time?: number;
  /** Asset files the test needs (unsupported when missing). */
  requires?: string[];
  /** Why the expected value is what it is. */
  note?: string;
  /** Detail smaller than a pixel (docs/MATERIAL_FUNCTIONS.md), checked as well as the metric: over `region`, the
   *  picture of one ray a pixel differs from the converged one (the test's `spp`) by at most `oneRay`, and the
   *  converged one from the same scene's at `supersample` (8) times the resolution, box-filtered down, where a
   *  pixel's footprint is that much smaller, by at most `converged`. Each is the mean absolute difference of the
   *  pixels' luminance over the mean luminance. A detail left unfiltered fails the first (one ray meets one of the
   *  many a pixel holds); one filtered to anything but what many rays a pixel show fails the second. (`oneRay` left
   *  out: the scene's own shading is noise at one ray, a rough surface's, and cannot tell.) Of an offline test: the
   *  two more pictures are offline renders. */
  prefiltered?: { region: Region; oneRay?: number; converged: number; supersample?: number };
}

/** The live renderer's approximations (renderer/src/gpu.rs `A_*`; docs/RUNTIME.md "How live differs from offline"):
 *  a live test without one of them is held to what the offline renderer gives. */
export const APPROX = {
  glassShadows: 1,
  mediaShadows: 2,
  cutoutPaths: 4,
  cutoutEmitters: 8,
  farEmitters: 16,
  cutoutDeep: 32,
  pathRegularization: 64,
  all: 127,
};

export const SIZE = { width: 160, height: 90 };

/** A pure Lambert surface (no specular lobe): radiance = albedo x irradiance / pi. */
export const lambert = (albedo: number, name = "lambert") =>
  new MeshPhysicalMaterial({ name, color: new Color().setRGB(albedo, albedo, albedo), roughness: 1, metalness: 0, specularIntensity: 0 });

export function plane(size: number, material: MeshStandardMaterial, name = "plane"): Mesh {
  const m = new Mesh(new PlaneGeometry(size, size), material);
  m.name = name;
  m.rotation.x = -Math.PI / 2;
  return m;
}

/** A scene with a uniform sky of `nits` (0 = black). */
export function sceneWithSky(nits: number): Scene {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, nits);
  return scene;
}

export function camera(scene: Scene, position: [number, number, number], target: [number, number, number], fov = 30): PerspectiveCamera {
  const c = new PerspectiveCamera(fov, 16 / 9, 0.01, 1000);
  c.position.set(...position);
  c.lookAt(...target);
  c.setManualExposure(0);
  scene.add(c);
  return c;
}

/** Test scene result with the defaults (small image, offline settings for an unbiased estimate). */
export function result(scene: Scene, cam: PerspectiveCamera, extra: Object3D[] = [], overrides: Record<string, unknown> = {}) {
  for (const o of extra) scene.add(o);
  return { scene, camera: cam, options: { name: "test", ...SIZE, preset: "cinematic" as const, overrides: { native: { energyCompensation: 0, ...overrides } } } };
}

export const CENTER: Region = [0.45, 0.45, 0.55, 0.55];

// ---- The animation tests' model (tests/render/data/morph-blend.glb, tools/make-animation-fixtures.ts) seen from one
// camera, and where its parts are on the picture in the poses the tests put it in. The model: a strip (x -0.15 ..
// 0.15, y 0 .. 1) whose upper half the joint "tip" (at y = 0.5) holds, and "blob", a quad at x 0.6 .. 1.0 that its
// morph target "lift" raises 0.3 m and leans. Under a uniform sky of 1 nit a region the model leaves shows 1 nit,
// and a region it covers its own surface, a few tenths of that.

export const MORPH_BLEND = "tests/render/data/morph-blend.glb";

/** The camera: the picture is 3.587 m wide and 2.018 m high at the model, its centre at (0.3, 0.55). */
export const animationView = (scene: Scene) => camera(scene, [0.3, 0.55, 3.2], [0.3, 0.55, 0], 35);

/** A region of the picture from one of the model's plane (x0 .. x1, y0 .. y1, metres). */
export const at = (x0: number, x1: number, y0: number, y1: number): Region => [0.5 + (x0 - 0.3) / 3.587, 0.5 - (y1 - 0.55) / 2.018, 0.5 + (x1 - 0.3) / 3.587, 0.5 - (y0 - 0.55) / 2.018];

/** The strip with its tip turned 45 degrees (half of the clip "bend"'s 90, or "bend" at its end at weight 0.5): where
 *  the strip's top is as the file has it (sky in this pose), and a patch of the turned half (sky as the file has it,
 *  and with the tip turned all the way). */
export const BENT = { restTop: at(-0.02, 0.12, 0.86, 0.96), turned: at(-0.262, -0.162, 0.662, 0.762) };

/** The blob with "lift" at 1: where the lower part of the blob is at the file's own weight of 0.5 (sky at 1), and a
 *  patch inside the lifted blob (above the blob at weight 0, half sky at 0.5). */
export const LIFTED = { below: at(0.68, 0.92, 0.37, 0.45), inside: at(0.8, 1.0, 0.62, 0.78) };

/** A box 0.24 m a side held 0.75 m up the tip's own axis, with the tip turned 45 degrees: where it is then, and where
 *  it would be with the tip as the file has it. */
export const HELD = { turned: at(-0.59, -0.47, 0.97, 1.09), rest: at(-0.06, 0.06, 1.19, 1.31) };
