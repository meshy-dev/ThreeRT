// After npm run build:hybrid. The default measures JS through a GPU wait.
// --window measures intervals between returns from present on a hidden
// swapchain. It keeps the GPU pipelined and never measures display scan-out.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const vendor = process.argv.includes("--vendor");
const out = join(root, vendor ? "out/hybrid-vendor" : "out/hybrid");
const bin = join(out, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
if (!existsSync(bin)) throw new Error("Run npm run build:hybrid first");

// --sustained covers a minute of simulated play for both ray resolutions.
const sustained = process.argv.includes("--sustained");
const full = process.argv.includes("--full-rays");
const windowed = process.argv.includes("--window");
const scaling = process.argv.includes("--scaling");
if ([sustained, windowed, vendor, scaling].filter(Boolean).length > 1) {
  throw new Error("Run --window, --scaling, --sustained and --vendor separately");
}
if (full && !vendor) throw new Error("--full-rays compares the reconstruction providers. Add --vendor");
const stem = process.argv.find(a => ["--window", "--scaling", "--sustained"].includes(a))?.slice(2)
  ?? (full ? "bench-full" : "bench");
const reconstruction: Record<string,string[]> = {
  native: ["--upscaler", "off"], fsr: ["--upscaler","fsr"], dlss: ["--upscaler","dlss"], rr: ["--denoiser","dlss-rr"],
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
  if (vendor) return Object.keys(reconstruction).filter(mode => {
    if (mode === "native") return true;
    if (mode === "fsr") return existsSync(join(out, "amd_fidelityfx_upscaler_vk.dll"));
    return process.platform !== "win32" || existsSync(join(out, "nvngx_dlss.dll"));
  });
  if (sustained || scene === "entry") return ["half-rays", "hybrid"];
  if (windowed) return ["raster", "half-rays", "hybrid"];
  if (scaling) return ["raster", "maps", "hybrid", "half-rays", "low", "temporal-half", "temporal-third"];
  const modes = ["raster", "maps", "visibility", "hybrid", "half-rays"];
  if (scene === "kaleido" || scene === "orrery") modes.push("double");
  if (scene === "circuit") modes.push("merged");
  return modes;
}

function preset(mode: string) {
  if (vendor) return ["--quality", "medium", "--ray-scale", full ? "1" : "0.5", ...reconstruction[mode]];
  if (mode.startsWith("temporal-")) return ["--quality", "low", "--upscaler", "temporal",
    "--render-scale", String(mode === "temporal-half" ? 0.5 : 1/3)];
  const flags = ["--upscaler", "off", "--ray-scale", mode === "half-rays" || mode === "low" ? "0.5" : "1"];
  if (mode === "double") flags.push("--bounces", "2");
  if (mode === "merged") flags.push("--merged");
  if (mode === "low") flags.push("--quality", "low");
  return flags;
}

let adapter = "";
const runs: { scene: string; mode: string; size: string; trial: number; us: number[]; first: number; stats: unknown; swapchain?: string; drainUs?: number; pipelines?: number; createUs?: number }[] = [];
for (let trial = 0; trial < trials; trial++) {
  for (const size of trial ? [...sizes].reverse() : sizes) {
    for (const scene of trial ? [...scenes].reverse() : scenes) {
      const list = modesFor(scene);
      // Reverse the order for the second trial to reduce ordering bias.
      for (const mode of trial ? list.reverse() : list) {
        const r = spawnSync(bin, [
          windowed ? "--window-bench" : "--bench",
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
        assert.equal(stats.bounce, !["raster", "maps", "visibility", "low", "temporal-half", "temporal-third"].includes(mode));
        if (vendor) {
          assert.equal(stats.reconstructionFallback, null);
          assert.equal(stats.upscaler, ({ native:"off", fsr:"fsr", dlaa:"dlss", dlss:"dlss", rr:"dlss-rr" } as Record<string,string>)[mode]);
          assert.equal(stats.reflectionRayWidth, (mode === "native" || mode === "dlaa" ? 960 : 640) * (full ? 2 : 1));
        } else if (stats.active) {
          const width = Number(size.split("x")[0]);
          const scale = mode === "temporal-half" ? 0.5 : mode === "temporal-third" ? 1/3 : 1;
          assert.equal(stats.reconstructionFallback, null);
          assert.equal(stats.upscaler, scale === 1 ? "off" : "temporal");
          assert.ok(Math.abs(stats.renderWidth - width * scale) <= 1);
          const half = ["half-rays", "low", "temporal-half", "temporal-third"].includes(mode);
          assert.equal(stats.reflectionRayWidth, Math.ceil(stats.renderWidth / (half ? 2 : 1)));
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
        const pattern = windowed ? /\[present-us\] (\[[^\n]+\])/ : /\[frame-us\] (\[[^\n]+\])/;
        const costs: number[] = JSON.parse(log.match(pattern)![1]);
        assert.equal(costs.length, frames);
        // Omit the exit/disposal frame as well as startup.
        const us = costs.slice(warmup, -1);
        runs.push({ trial, scene, mode, size, us, first: costs[0], stats,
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
  const us = set.flatMap(r => r.us).sort((a,b) => a-b);
  const p = (q: number) => us[Math.ceil(q*us.length)-1]/1000;
  const mean = us.reduce((s,x) => s+x, 0)/us.length/1000;
  return { scene, size, mode, frames: us.length, mean, p50:p(0.5), p95:p(0.95), p99:p(0.99),
    over60:us.filter(t=>t>1e6/60).length, over30:us.filter(t=>t>1e6/30).length,
    first:set.map(r=>r.first/1000), stats:item.stats,
    ...(windowed && {swapchain:item.swapchain, drainMs:set.map(r=>r.drainUs!/1000)}) };
});
writeFileSync(join(out, stem + ".json"), JSON.stringify({ adapter, warmup, measured, trials, results }, null, 2));
console.log("[bench] " + adapter + "  " + join(out, stem + ".json"));
