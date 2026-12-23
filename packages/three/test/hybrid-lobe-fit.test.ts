import { test } from "node:test";
import assert from "node:assert/strict";
import { lobeFit } from "../src/hybrid-physical.ts";

const count = 4096;
const reversed = Array.from({ length: count }, (_, i) => {
  let value = 0;
  for (let bit = 0, n = i; bit < 12; bit++, n >>= 1) value = value * 2 + (n & 1);
  return (value + 0.5) / count;
});

// GGX with the visibility term of the hits, over half vectors in its own density.
function integrate(roughness: number, nv: number) {
  const a = roughness ** 2, side = Math.sqrt(1 - nv * nv);
  let sum = 0, edge = 0;
  for (let i = 0; i < count; i++) {
    const v = reversed[i]!, cosine = Math.sqrt((1 - v) / (1 + (a * a - 1) * v));
    const vh = side * Math.sqrt(1 - cosine ** 2) * Math.cos(2 * Math.PI * (i + 0.5) / count) + nv * cosine;
    const nl = 2 * vh * cosine - nv;
    if (vh <= 0 || nl <= 0) continue;
    const visibility = 0.5 / (nl * (a + (1 - a) * nv) + nv * (a + (1 - a) * nl));
    const weight = visibility * 4 * nl * vh / cosine;
    sum += weight;
    edge += weight * (1 - vh) ** 5;
  }
  return { lost: 1 - sum / count, edge: edge / count };
}

const evaluate = (fit: number[], across: number[], down: number[]) =>
  across.reduce((total, a, i) => total + a * down.reduce((row, d, j) => row + d * fit[4 * i + j]!, 0), 0);

test("the fitted reflectance of a lobe follows its integral", () => {
  for (const roughness of [0.045, 0.2, 0.4, 0.6, 0.8, 1]) for (const nv of [0.2, 0.4, 0.6, 0.8, 1]) {
    const x = 1 - nv, r = roughness, exact = integrate(r, nv);
    const lost = evaluate(lobeFit.lost, [r, r ** 2, r ** 3, r ** 5], [1, x, x ** 3, x ** 6]);
    const edge = evaluate(lobeFit.edge, [1, r, r ** 2, r ** 3], [x ** 2, x ** 3, x ** 5, x ** 8]);
    assert.ok(Math.abs(lost - exact.lost) < 0.03, `lost at ${r}, ${nv}: ${lost} for ${exact.lost}`);
    assert.ok(Math.abs(edge - exact.edge) < 0.035, `edge at ${r}, ${nv}: ${edge} for ${exact.edge}`);
  }
});
