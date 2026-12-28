import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid, planSampling, rayTracingOptions, type RayTracingOptions } from "../src/hybrid/settings/options.ts";
import { shadersOf } from "./view-program.ts";

test("per-effect grids inherit the profile and reject unsupported scales", () => {
  for (const key of ["shadowRayScale", "diffuseRayScale", "reflectionRayScale"] as const) {
    for (const value of [null, 0, 0.25, 0.75, 2, NaN, "1"]) {
      assert.throws(() => rayTracingOptions({ [key]: value }), new RegExp(key));
    }
  }
  const base = rayTracingOptions({ quality: "low", shadowRayScale: 0.5, diffuseSamples: 1, reflectionSamples: 1 });
  assert.deepEqual(planRayGrid(base), { shadow: 2, diffuse: 2, reflection: 2, receivers: 2, dispatch: 2, hasHalf: true, mixed: false });
  assert.deepEqual(planRayGrid({ ...base, reflectionRayScale: 1 }),
    { shadow: 2, diffuse: 2, reflection: 1, receivers: 1, dispatch: 1, hasHalf: true, mixed: true });
});

test("the shadow rays of a pixel stay its own when a game lowers the common ray scale", () => {
  // Without rays for light there is a single grid, that of the shadows.
  assert.deepEqual(planRayGrid(rayTracingOptions({ quality: "low", rayScale: 0.5 })),
    { shadow: 1, diffuse: 1, reflection: 1, receivers: 1, dispatch: 1, hasHalf: false, mixed: false });
  for (const quality of ["medium", "high"] as const) {
    const pixels = { shadow: 1, diffuse: 2, reflection: 2, receivers: 2, dispatch: 1, hasHalf: true, mixed: true };
    assert.deepEqual(planRayGrid(rayTracingOptions({ quality })), pixels);
    assert.deepEqual(planRayGrid(rayTracingOptions({ quality, rayScale: 0.5 })), pixels);
    assert.equal(planRayGrid(rayTracingOptions({ quality, shadowRayScale: 0.5 })).shadow, 2);
    // A joint denoiser always has full grids, and its share of these rays is no smaller.
    const { spread } = planSampling(rayTracingOptions({ quality, denoiser: "dlss-rr" })).rays.provided;
    assert.deepEqual(spread, { shadow: 1, diffuse: 0.25, reflection: 0.25 });
  }
});

test("finer shadows leave the rays for reflections and diffuse light on their own grid", () => {
  const strides = (options: RayTracingOptions) => {
    const { shadows, "receiver rays": rays, resolve } = shadersOf({
      paths: () => "// secondary lighting", motion: true, grid: planRayGrid(rayTracingOptions(options)),
    });
    assert.doesNotMatch(rays, /const (diffuse|reflection)Stride = 1i/);
    assert.match(resolve, /textureLoad\(raw, q \/ stride[^]*textureLoad\(specularIn, q \/ receiverStride/);
    return [shadows, rays].map(code => code.match(/const stride = (.)i/)![1]);
  };
  assert.deepEqual(strides({ quality: "high" }), ["1", "2"]);
  assert.deepEqual(strides({ quality: "high", globalIllumination: false }), ["1", "2"]);
  assert.deepEqual(strides({ quality: "high", reflections: false }), ["1", "2"]);
  assert.deepEqual(strides({ quality: "high", shadowRayScale: 0.5 }), ["2", "2"]);
});

test("inactive lobes cannot enlarge the dispatch or enable an extra resolve", () => {
  const off = rayTracingOptions({ quality: "low", denoiser: "off", shadowRayScale: 0.5, reflections: false, globalIllumination: false,
    reflectionRayScale: 1, diffuseRayScale: 1 });
  assert.equal(planRayGrid(off).dispatch, 2);
  assert.equal(planRayGrid(off).mixed, false);
  const onlyMirror = { ...off, shadows: false, aoRadius: 0, reflectionSamples: 1 };
  const resolves = (options: typeof onlyMirror) => !!shadersOf({ grid: planRayGrid(options), denoiser: "off" }).resolve;
  assert.equal(resolves(onlyMirror), false);
  assert.equal(resolves({ ...onlyMirror, aoRadius: 1, aoSamples: 1 }), true);
  assert.equal(planRayGrid({ ...onlyMirror, aoSamples: 0, shadowRayScale: 0.5 }).mixed, false);
});

test("uniform overrides compile the same sampling and filter programs as rayScale", () => {
  for (const scale of [0.5, 1] as const) {
    const settings = { diffuseSamples: 1, reflectionSamples: 1 };
    const grid = planRayGrid({ ...settings, rayScale: scale });
    const explicit = planRayGrid({ ...settings, shadowRayScale: scale, diffuseRayScale: scale, reflectionRayScale: scale });
    const code = (grid: typeof explicit) => shadersOf({ grid, paths: () => "// secondary lighting", motion: true, sampling: "adaptive" });
    assert.deepEqual(code(explicit), code(grid));
    assert.equal(code(grid).resolve.match(/for \(var y = -radius/g)?.length, 1);
  }
});

test("the interleaved bounce brings its wide estimate, and nothing else pays for it", () => {
  const settings = { shadowSamples: 1, aoSamples: 1, aoRadius: 1.5, interleavedAO: true, interleavedGI: true,
    denoiser: "temporal" } as const;
  assert.equal(planSampling({ ...settings, diffuseSamples: 0, reflectionSamples: 0 }).interleavedGI, true);
  const code = (interleavedAO: boolean, interleavedGI: boolean) =>
    Object.values(shadersOf({ motion: true, interleavedAO, interleavedGI })).join("");
  for (const entry of ["fn widenRows", "fn widenColumns", "wideIn"]) {
    assert.ok(code(true, true).includes(entry), entry);
    assert.ok(!code(true, false).includes(entry) && !code(false, false).includes(entry), entry);
  }
});

test("a surface too rough for reflection rays skips the resolve gather around it", () => {
  const split = planRayGrid({ rayScale: 1, reflectionRayScale: 0.5, diffuseSamples: 1, reflectionSamples: 1 });
  const resolve = (overrides: Record<string, unknown>) =>
    shadersOf({ grid: split, paths: () => "// secondary lighting", motion: true, radianceCache: true, ...overrides }).resolve;
  const withProbes = resolve({ screenProbes: true });
  assert.equal(withProbes.split("if (rough < 0.4) {").length, 2);
  assert.match(withProbes, /if \(rough < 0\.4\) \{\n  for \(var y = -radius2;/);
  // Without probes or a roughness cutoff, diffuse rays still feed rough specular lobes.
  assert.doesNotMatch(resolve({ screenProbes: false }), /rough < 0\.4/);
  // With reflectionRoughness on a split grid, the reflection loop itself is skipped.
  const limited = resolve({ screenProbes: false, reflectionRoughness: 0.6 });
  assert.match(limited, /if \(reflects\) \{\n  for \(var y = -radius2;/);
  assert.equal(limited.split("if (reflects)").length, 2);
  const both = resolve({ screenProbes: true, reflectionRoughness: 0.6 });
  assert.match(both, /if \(rough < 0\.4 && reflects\) \{\n  for \(var y = -radius2;/);
  // On a shared shadow and reflection grid, shadows still gather and only specular skips rough pixels.
  const shared = planRayGrid({ shadowRayScale: 0.5, reflectionRayScale: 0.5, diffuseSamples: 1, reflectionSamples: 1 });
  const sharedCode = resolve({ grid: shared, screenProbes: true });
  assert.doesNotMatch(sharedCode, /if \(rough < 0\.4\) \{\n  for \(var y = -radius2;/);
  assert.match(sharedCode, /for \(var y = -radius2;[^]*if \(rough < 0\.4\) \{\n      let sample =/);
});

test("with screen probes, the reflection filter excludes rough pixels that sent no rays", () => {
  const split = planRayGrid({ rayScale: 1, reflectionRayScale: 0.5, diffuseSamples: 1, reflectionSamples: 1 });
  const filterOf = (overrides: Record<string, unknown>) =>
    shadersOf({
      grid: split, paths: () => "// secondary lighting", motion: true, radianceCache: true,
      reflectionDenoising: true, ...overrides,
    })["reflection history"]!;
  const withProbes = filterOf({ screenProbes: true });
  assert.match(withProbes, /if \(rough >= 0\.4 \|\| strength < 0\.02/);
  assert.match(withProbes, /if \(there >= 0\.4 \|\| gap > 0\.08/);
  assert.match(withProbes, /if \(rough >= 0\.0 && rough < 0\.4 && textureLoad\(depth,q,0\) < 1\.0\)/);
  assert.match(withProbes, /if \(hasPast && rough >= 0\.0 && rough < 0\.4\)/);
  assert.match(withProbes, /if \(rough >= 0\.4 \|\| rough < 0\.0/);
  const both = filterOf({ screenProbes: true, reflectionRoughness: 0.6 });
  assert.match(both, /if \(there >= 0\.4 \|\| there >= params\.reflectionLimit \|\| gap > 0\.08/);
  assert.match(both, /if \(rough >= 0\.0 && rough < 0\.4 && rough < params\.reflectionLimit && textureLoad\(depth,q,0\) < 1\.0\)/);
  // Without probes or reflectionRoughness, rough pixels remain part of the reflection filter.
  const plain = filterOf({ screenProbes: false });
  assert.doesNotMatch(plain, /there >= 0\.4|rough < 0\.4|rough >= 0\.4/);
});
