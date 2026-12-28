// Matched camera timelines for measurements and lossless captures. Only the
// reference runs raise the other signal limits. Keep the same ray grid.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const root = join(import.meta.dirname, "..");
export const dir = join(root, "out/hybrid");
export const work = resolve(process.env.THREERT_FILM_DIR || join(dir,"film"), "sampling");
const exe = join(dir, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
export const scenes = ["circuit","gallery","kaleido","orrery"];
export const modes = ["sobol-1","sobol-2","sobol-4","adaptive-4"];
export const references = ["sobol-64", "sobol-48"];
export const settings = { size: "1920x1080", fps: 60, bounces: 1, warmup: 30, measured: 90 };
export const frames = settings.warmup + settings.measured + 1;
export const builds = () => [exe,join(dir,"runtime.js"),join(dir,"sample.js")].map(file =>
  createHash("sha256").update(readFileSync(file)).digest("hex"));
export const frameDir = (scene: string, mode: string) => join(work, scene + "-" + mode);
export const shot = (scene: string, mode: string, frame: number) =>
  join(frameDir(scene,mode), String(frame).padStart(5,"0") + ".png");

type Run = "counts" | "gpu" | "frame" | "capture";
export function run(scene: string, mode: string, probe: Run) {
  const [sampling, count] = mode.split("-");
  const spatial = mode === "sobol-64";
  const options = {
    counts: ["--sampling-counters","--reflection-counters"], gpu: ["--gpu-profile"],
    frame: ["--bench"], capture: ["--sequence",frameDir(scene,mode)],
  };
  const args = ["--scene", scene, "--reflection-mode", "hardware", "--size", settings.size,
    "--live", "--upscaler", "off", ...["--ray-scale", "--shadow-ray-scale"].flatMap(flag => [flag, spatial ? "1" : "0.5"]),
    "--quality", references.includes(mode) ? "ultra" : "medium",
    "--denoiser", spatial ? "spatial" : "temporal",
    "--bounces", String(settings.bounces), "--ray-sampling", sampling, "--reflection-samples", count,
    "--frames", String(frames), "--at", scene === "kaleido" ? "4.2" : "0", "--duration", String(frames/settings.fps),
    "--fps", "1000", "--timeout", "180", ...options[probe]];
  const r = spawnSync(exe,args,{ cwd:root, encoding:"utf8", timeout:200_000, maxBuffer:32<<20, windowsHide:true });
  if (r.error) throw r.error;
  const log = r.stdout + r.stderr;
  assert.equal(r.status, 0, log.slice(-2400));
  assert.doesNotMatch(log, /uncaptured|device lost|validation error|\[error\]/i);
  const match = log.match(/\[hybrid\] (.+), hardware ray queries: true/);
  assert.ok(match, "Native ray queries required");
  const adapter = match[1];
  const stats = [...log.matchAll(/\[log\] hybrid (\{.*\})/g)].map(m => JSON.parse(m[1]));
  const last = stats.at(-1);
  assert.equal(stats[0]?.historyFrames,spatial ? 0 : 1);
  assert.ok(last.active && last.bounce && last.upscaler === "off");
  assert.ok(spatial ? last.denoiser === "spatial" : last.historyFrames > 1 && last.denoiser === "temporal");
  assert.deepEqual([last.renderWidth,last.renderHeight,last.reflectionRayWidth,last.reflectionRayHeight], spatial ? [1920,1080,1920,1080] : [1920,1080,960,540]);
  assert.equal(last.reflectionMode, "hardware");
  assert.equal(last.raySampling, sampling);
  assert.equal(log.includes("[log] reflection-counters "),probe === "counts");
  assert.equal(log.includes("[log] sampling-counters "),probe === "counts");
  assert.equal(log.includes("[gpu-profile] "),probe === "gpu");
  assert.equal(log.includes("[frame-us] "),probe === "frame" || probe === "gpu");
  return { log, adapter, stats:last };
}
