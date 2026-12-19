// After npm run build:hybrid. The default measures JS through a GPU wait.
// --window measures intervals between returns from present. The GPU stays
// pipelined. Add --visible to show the window while timing.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { frameBudget, pacing, windowOptions, windowSample, type WindowSample } from "./three/presentation.ts";

const root = join(import.meta.dirname, "..");
const vendor = process.argv.includes("--vendor");
const out = join(root, vendor ? "out/hybrid-vendor" : "out/hybrid");
const bin = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(bin)) throw new Error("Run npm run build:hybrid first");

// --sustained covers a minute of simulated play for both live presets.
const sustained = process.argv.includes("--sustained");
const full = process.argv.includes("--full-rays");
const options = windowOptions(process.argv);
const { windowed, visible } = options;
if (process.argv.includes("--frames-in-flight")) {
  throw new Error("Use profile:hybrid -- --app <dir> --frames-in-flight N for offscreen queue timing");
}
const scaling = process.argv.includes("--scaling");
if ([sustained, windowed, vendor, scaling].filter(Boolean).length > 1) {
  throw new Error("Run --window, --scaling, --sustained and --vendor separately");
}
if (full && !vendor) throw new Error("--full-rays compares the reconstruction providers. Add --vendor");
const stem = process.argv.find(a => ["--window", "--scaling", "--sustained"].includes(a))?.slice(2)
  ?? (full ? "bench-full" : "bench");
const reconstruction: Record<string,string[]> = {
  native: [], fsr: ["--upscaler","fsr"], dlss: ["--upscaler","dlss"], rr: ["--denoiser","dlss-rr"],
  dlaa: ["--upscaler","dlss","--render-scale","1"],
};
const warmup = scaling ? 30 : 60;
const measured = sustained ? 3600 : windowed ? 360 : scaling ? 120 : 180;
const frames = warmup + measured + 1;
const timeout = sustained ? 600 : scaling ? 240 : 90;
const trials = sustained ? 1 : 2;
const sizes = sustained || vendor || windowed ? ["1920x1080"] : ["1280x720", "1920x1080"];
const scenes = scaling ? ["circuit"] : ["circuit", "gallery", "kaleido", "orrery"];
const entryPath = join(out, "bench-circuit.js");
if (windowed) {
  const { bundleHybridEntry } = await import("./hybrid-entry.ts");
  writeFileSync(entryPath, await bundleHybridEntry(join(root, "webgpu/sample/circuit-app.ts")));
  scenes.push("entry");
} else if (!sustained && !vendor && !scaling) scenes.push("studio");

function modesFor(scene: string) {
  if (vendor) return Object.keys(reconstruction);
  if (sustained || scene === "entry") return ["balanced", "hybrid"];
  if (windowed) return ["raster", "balanced", "hybrid"];
  if (scaling) return ["raster", "maps", "hybrid", "balanced", "performance", "fsr-half", "fsr-third"];
  const modes = ["raster", "maps", "visibility", "hybrid", "balanced"];
  if (scene === "kaleido" || scene === "orrery") modes.push("single");
  if (scene === "circuit") modes.push("merged");
  return modes;
}

function preset(mode: string) {
  if (vendor) return [full ? "--live" : "--balanced", ...reconstruction[mode]];
  if (mode === "single") return ["--bounces", "1"];
  if (mode === "balanced") return ["--balanced"];
  if (mode === "merged") return ["--merged"];
  if (mode === "performance") return ["--quality", "performance"];
  if (mode.startsWith("fsr-")) return ["--quality", "performance", "--upscaler", "fsr",
    "--render-scale", String(mode === "fsr-half" ? 0.5 : 1/3)];
  return [];
}

let adapter = "";
const runs: {
  scene: string; mode: string; size: string; trial: number; us: number[]; first: number; stats: unknown;
  partsUs?: number[][]; window?: WindowSample["window"]; swapchain?: string;
  drainUs?: number; pipelines?: number; createUs?: number;
}[] = [];
for (let trial = 0; trial < trials; trial++) {
  for (const size of trial ? [...sizes].reverse() : sizes) {
    for (const scene of trial ? [...scenes].reverse() : scenes) {
      const list = modesFor(scene);
      // Reverse the order for the second trial to reduce ordering bias.
      for (const mode of trial ? list.reverse() : list) {
        const r = spawnSync(bin, [
          windowed ? "--window-bench" : "--bench",
          ...options.flags,
          ...(scene === "entry" ? ["--script", entryPath] : ["--scene", scene]),
          "--mode", ["raster", "maps", "visibility"].includes(mode) ? mode : "hybrid",
          "--frames", String(frames), "--fps", "1000", "--timeout", String(timeout), "--size", size,
          "--duration", String(frames / 60), "--at", scene === "kaleido" ? "4.2" : "0",
          ...preset(mode),
        ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: (timeout + 30) * 1000 });
        if (r.error) throw r.error;
        const log = r.stderr + r.stdout;
        assert.equal(r.status, 0, log);
        assert.doesNotMatch(log, /uncaptured|validation error|device lost|\[error\]/i);
        const gpu = log.match(/\[hybrid\] (.+), hardware ray queries: true/);
        if (!gpu) throw new Error("Native ray queries required for benchmarking");
        if (!adapter) adapter = gpu[1];
        assert.equal(gpu[1], adapter);
        const lines = [...log.matchAll(/\[log\] (hybrid|entry) (\{[^\n]+\})/g)];
        const last = lines.at(-1)!;
        assert.equal(last?.[1], scene === "entry" ? "entry" : "hybrid", log);
        const stats = JSON.parse(last[2]);
        assert.equal(stats.active, !["raster", "maps"].includes(mode));
        assert.equal(stats.bounce, !["raster", "maps", "visibility"].includes(mode));
        if (vendor) {
          assert.equal(stats.reconstructionFallback, null);
          assert.equal(stats.upscaler, ({ native:"off", fsr:"fsr", dlaa:"dlss", dlss:"dlss", rr:"dlss-rr" } as Record<string,string>)[mode]);
          assert.equal(stats.rayWidth, (mode === "native" || mode === "dlaa" ? 960 : 640) * (full ? 2 : 1));
        } else if (stats.active) {
          const width = Number(size.split("x")[0]);
          const scale = mode === "fsr-half" ? 0.5 : mode === "fsr-third" ? 1/3 : 1;
          assert.equal(stats.reconstructionFallback, null);
          assert.equal(stats.upscaler, scale === 1 ? "off" : "fsr");
          assert.ok(Math.abs(stats.renderWidth - width * scale) <= 1);
          const half = ["balanced", "performance", "fsr-half", "fsr-third"].includes(mode);
          assert.equal(stats.rayWidth, Math.ceil(stats.renderWidth / (half ? 2 : 1)));
        }
        assert.equal(stats.skippedMeshes, scene === "orrery" && mode === "visibility" ? 2 : 0);
        if ((scene === "circuit" || scene === "entry") && stats.active) {
          assert.equal(stats.instances, mode === "merged" ? 76 : 578, "wrong track layout");
          assert.equal(stats.triangles, 11928, "the two layouts must draw the same track");
        }
        assert.equal(stats.normalUploadBytes, 0);
        const swapchain = log.match(/\[swapchain\] (\d+x\d+) (\w+) drain_us=(\d+)/);
        if (windowed) assert.equal(swapchain?.[1], size, log);
        const creation = log.match(/\[first-pipelines\] count=(\d+) create_us=(\d+)/);
        const timing = windowed ? windowSample(log, warmup, measured, options) : undefined;
        const costs: number[] = timing ? [] : JSON.parse(log.match(/\[frame-us\] (\[[^\n]+\])/)![1]);
        if (!timing) assert.equal(costs.length, frames);
        // Omit the exit/disposal frame as well as startup.
        const us = timing?.us ?? costs.slice(warmup, -1);
        runs.push({ trial, scene, mode, size, us, first: timing?.first ?? costs[0], stats,
          ...(timing && { window: timing.window, partsUs: timing.partsUs }),
          ...(creation && { pipelines: Number(creation[1]), createUs: Number(creation[2]) }),
          ...(swapchain && { swapchain: swapchain[2], drainUs: Number(swapchain[3]) }) });
        const ms = us.reduce((s,x) => s+x, 0)/us.length/1000;
        console.log(`[bench] ${trial+1}/${trials} ${size} ${scene} ${mode} mean ${ms.toFixed(2)} ms`);
        writeFileSync(join(out, stem + "-raw.json"), JSON.stringify({ adapter, warmup, measured, runs }));
      }
    }
  }
}

const results = runs.filter(x => x.trial === 0).map(item => {
  const { scene, size, mode } = item;
  const set = runs.filter(r => r.scene === scene && r.mode === mode && r.size === size);
  assert.equal(set.length, trials);
  const us = set.flatMap(r => r.us).sort((a,b) => a-b);
  const p = (q: number) => us[Math.ceil(q*us.length)-1]/1000;
  const mean = us.reduce((s,x) => s+x, 0)/us.length/1000;
  return { scene, size, mode, mean, p50:p(0.5), p95:p(0.95), p99:p(0.99),
    ...(windowed ? pacing(set) : frameBudget(us)),
    first:set.map(r=>r.first/1000), stats:item.stats,
    ...(windowed && {swapchain:item.swapchain, drainMs:set.map(r=>r.drainUs!/1000)}) };
});
writeFileSync(join(out, stem + ".json"), JSON.stringify({ adapter, warmup, measured, trials, visible, results }, null, 2));
console.log("[bench] " + adapter + "  " + join(out, stem + ".json"));
