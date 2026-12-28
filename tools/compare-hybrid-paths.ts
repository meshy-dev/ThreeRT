// Compare the same 90 animation frames as profile-hybrid.ts --paths,
// independent of GPU timing. Disable PNG encoding only in the timing run.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { difference } from "./hybrid-pixels.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "out/hybrid");
const exe = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(exe)) throw new Error("Run npm run build:hybrid first");
const scratch = join(process.env.THREERT_FILM_DIR || out, "path-frames");
const warmup = 30, measured = 90, frames = warmup + measured + 1;
const size = "1920x1080";
type Sample = ReturnType<typeof difference> & { frame: number };
const results: { scene: string; mode: string; median: Sample; p95: Sample; samples: Sample[] }[] = [];
let adapter = "";
for (const scene of ["circuit", "gallery", "kaleido", "orrery"]) {
  for (const mode of ["hybrid", "half-rays"]) {
    const dir = (n: number) => join(scratch, scene + "-" + mode + "-" + n);
    for (const n of [1, 2]) {
      mkdirSync(dir(n), { recursive: true });
      const r = spawnSync(exe, ["--scene", scene, "--sequence", dir(n), "--frames", String(frames),
        "--duration", String(frames / 60), "--fps", "1000", "--at", scene === "kaleido" ? "4.2" : "0",
        "--size", size, "--timeout", "180", "--bounces", String(n), "--live", "--upscaler", "off",
        ...["--ray-scale", "--shadow-ray-scale"].flatMap(flag => [flag, mode === "half-rays" ? "0.5" : "1"])],
      { cwd: root, encoding: "utf8", timeout: 200000, windowsHide: true });
      if (r.error) throw r.error;
      const log = r.stderr + r.stdout;
      assert.equal(r.status, 0, log.slice(-1200));
      assert.doesNotMatch(log, /uncaptured|validation error|device lost|\[error\]/i);
      const device = log.match(/\[hybrid\] (.+), hardware ray queries: true/);
      assert.ok(device);
      adapter ||= device[1];
      assert.equal(adapter, device[1]);
      const last = JSON.parse(Array.from(log.matchAll(/\[log\] hybrid (\{[^\n]+\})/g)).at(-1)![1]);
      assert.ok(last.active && last.bounce && last.denoiser === "temporal");
      assert.equal(last.reflectionRayWidth, mode === "half-rays" ? 960 : 1920);
    }
    const samples: Sample[] = [];
    for (let frame = warmup; frame < frames - 1; frame++) {
      const [a,b] = await Promise.all([1, 2].map(n =>
        sharp(join(dir(n), String(frame).padStart(5,"0") + ".png")).removeAlpha().raw().toBuffer()));
      assert.equal(a.length, 1920 * 1080 * 3);
      samples.push({ frame, ...difference(a, b) });
    }
    const sorted = samples.toSorted((a,b) => a.over16 - b.over16);
    const median = sorted[Math.ceil(sorted.length * .5) - 1], p95 = sorted[Math.ceil(sorted.length * .95) - 1];
    console.log(scene, mode, "P50 / P95 percent over 16", median.over16, p95.over16);
    results.push({ scene, mode, median, p95, samples });
    writeFileSync(join(out, "path-changes.json"), JSON.stringify({ adapter, size, warmup, measured, results }, null, 2));
  }
}
