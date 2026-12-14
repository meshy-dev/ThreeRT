// The renderer's tone operators against three.js's own (renderer/src/post.rs `operators`; `tonemapper.type` of a
// preset's post chain: docs/RUNTIME.md "The post chain"). three.js has its operators as shader functions only, so
// they are evaluated where they run: a page in this machine's Chrome draws a row of colours through each function
// of three.js's own shader chunk into a float target and reads it back. The renderer's side is
// renderer/examples/post_check.rs on the same rows.
//
//   node tools/check-tone-mapping.ts            exit 1 where an operator misses post_check's target
//   node tools/check-tone-mapping.ts --rows     also print the rows renderer/src/post.rs's unit test holds
//
// The tables stay in out/tone-mapping/ (`operator-<name>.csv`: exposed linear sRGB in, display-linear sRGB out,
// not clipped).
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch, root, serve } from "./three/browser.ts";

/** The renderer's names for three.js's functions. */
const OPERATORS: [name: string, fn: string][] = [
  ["linear", "LinearToneMapping"],
  ["reinhard", "ReinhardToneMapping"],
  ["cineon", "CineonToneMapping"],
  ["aces-filmic", "ACESFilmicToneMapping"],
  ["agx", "AgXToneMapping"],
  ["neutral", "NeutralToneMapping"],
];

/**
 * The colours: the rows the unit test holds, greys an eighth of a stop apart over 2^-12 .. 2^6, the six primaries
 * and secondaries a stop apart over 2^-6 .. 2^4, then 1024 colours each channel of which is drawn alone from
 * 2^-9 .. 2^5 (a third of them with one channel at 0).
 */
function colours(): number[][] {
  const out: number[][] = [
    [0, 0, 0], [0.18, 0.18, 0.18], [1, 1, 1], [4, 4, 4], [0.8, 0.2, 0.05], [0.02, 0.3, 2.5], [6, 0.5, 0.1], [0.5, 0, 1.5],
  ];
  for (let k = 0; k <= 144; k++) out.push(Array(3).fill(2 ** (-12 + k / 8)));
  for (const hue of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [0, 1, 1], [1, 0, 1]]) for (let s = -6; s <= 4; s++) out.push(hue.map((c) => c * 2 ** s));
  let seed = 0x9e3779b9;
  const next = () => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) / 2 ** 32;
  };
  for (let k = 0; k < 1024; k++) {
    const c = [0, 0, 0].map(() => 2 ** (-9 + next() * 14));
    if (k % 3 === 0) c[Math.floor(next() * 3)] = 0;
    out.push(c);
  }
  return out;
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>three.js tone mapping</title><script type="module">
import * as THREE from "/node_modules/three/build/three.module.js";
const colours = (${colours.toString()})();
const n = colours.length;
const renderer = new THREE.WebGLRenderer();
const input = new THREE.DataTexture(new Float32Array(colours.flatMap((c) => [...c, 1])), n, 1, THREE.RGBAFormat, THREE.FloatType);
input.needsUpdate = true;
const target = new THREE.WebGLRenderTarget(n, 1, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
const camera = new THREE.Camera();
const out = {};
for (const [name, fn] of ${JSON.stringify(OPERATORS)}) {
  // three.js's own chunk, its functions called as its renderers call them (an exposure of 1).
  const material = new THREE.ShaderMaterial({
    uniforms: { colours: { value: input }, toneMappingExposure: { value: 1 } },
    vertexShader: "varying vec2 at; void main() { at = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: "uniform sampler2D colours; varying vec2 at;\\n#include <tonemapping_pars_fragment>\\nvoid main() { gl_FragColor = vec4(" + fn + "(texture2D(colours, at).rgb), 1.0); }",
    depthTest: false,
  });
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
  renderer.setRenderTarget(target);
  renderer.render(scene, camera);
  const px = new Float32Array(n * 4);
  renderer.readRenderTargetPixels(target, 0, 0, n, 1, px);
  out[name] = colours.map((c, k) => [...c, px[k * 4], px[k * 4 + 1], px[k * 4 + 2]]);
}
window.__result = { three: THREE.REVISION, renderer: renderer.getContext().getParameter(renderer.getContext().VERSION), tables: out };
</script>
`;

const dir = join(root, "out/tone-mapping");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "page.html"), PAGE);
const { server, origin } = await serve();
const browser = await launch((line) => console.error(line));
let result: { three: string; renderer: string; tables: Record<string, number[][]> };
try {
  result = await browser.run(`${origin}/out/tone-mapping/page.html`, 60_000);
} finally {
  browser.close();
  server.close();
}
console.log(`three.js r${result.three} (${result.renderer}): ${Object.values(result.tables)[0].length} colours through each of ${OPERATORS.length} functions`);
// (The linear function clips at 1 itself; the renderer's leaves that to the display, as post_check does both sides.)
/** A float as nine digits tell it apart from its neighbours, without the zeros a decimal ends in. */
const digits = (v: number) => {
  const s = Math.fround(v).toPrecision(9);
  return s.includes("e") || !s.includes(".") ? s : s.replace(/\.?0+$/, "");
};
for (const [name] of OPERATORS) {
  const rows = result.tables[name];
  if (rows.some((r) => r.some((v) => !Number.isFinite(v)))) throw new Error(`${name}: a value that is not a number came back`);
  writeFileSync(join(dir, `operator-${name}.csv`), ["in_r,in_g,in_b,out_r,out_g,out_b", ...rows.map((r) => r.map(digits).join(","))].join("\n") + "\n");
}
if (process.argv.includes("--rows")) {
  for (const [name] of OPERATORS) console.log(`${name}: ${result.tables[name].slice(0, 8).map((r) => `[${r.slice(3).map(digits).join(", ")}]`).join(", ")}`);
}
const check = spawnSync("cargo", ["run", "--release", "--locked", "--quiet", "--example", "post_check", "--", dir], { cwd: join(root, "renderer"), stdio: "inherit" });
process.exit(check.status ?? 1);
