// Independent runs: reading timestamps stalls the queue, and a hidden
// swapchain can be paced by the driver or the OS. Retain both raw series.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface Sample {
  frame: number;
  ns: number | null;
  passes: { kind: string; ns: number | null; labels: string[] }[];
}

function times(values: number[]) {
  const sorted = values.toSorted((a,b)=>a-b);
  assert.ok(sorted.length && sorted.every(Number.isFinite));
  const mean = sorted.reduce((a,b)=>a+b,0)/sorted.length;
  const percentile = (q:number) => sorted[Math.ceil(sorted.length*q)-1];
  return { mean, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1)! };
}

export function applicationTimings() {
  function option(key: string) {
    const i = process.argv.indexOf(key);
    if (i < 0) return;
    const value = process.argv[i+1];
    if (!value || value.startsWith("--")) throw new Error("Expected a value for "+key);
    return value;
  }
  const dir = resolve(option("--app")!);
  const exe = join(dir,process.platform === "win32" ? "threert-hybrid.exe" : "threert-hybrid");
  if (!existsSync(exe)) throw new Error("Build the native hybrid app first");
  if (process.argv.includes("--paths")) throw new Error("--paths is for built-in scenes");
  const warmup = Number(option("--warmup") ?? 40);
  const measured = Number(option("--frames") ?? 120);
  assert.ok(Number.isSafeInteger(warmup) && warmup >= 0 && Number.isSafeInteger(measured) && measured > 0);
  const frames = warmup+measured+1;
  const size = option("--size") ?? "1280x720";
  const window = process.argv.includes("--window");
  const presentMode = option("--present-mode");
  if (presentMode && !window) throw new Error("--present-mode needs --window");
  const stages = ["events","acquire","setup","callback","endFrame","present"];
  type Acquire = { attempts: number; longestAttemptMs: number };
  const samples: {trial:number; mode:string; device:Sample[]; present:number[]; parts:number[][]; acquire?:Acquire[]; swapchain?:string}[] = [];
  let adapter = "";
  const modes = ["raster","hybrid"];
  for (const trial of [0,1]) for (const mode of trial ? modes.toReversed() : modes) {
    const run = (flag:string) => {
      const result = spawnSync(exe,[flag,"--size",size,"--frames",String(frames),"--duration",String(frames/60),
        "--timeout","240","--fps","1000","--mode",mode,
        ...(flag === "--window-bench" && presentMode ? ["--present-mode",presentMode] : [])],{
        encoding:"utf8",cwd:dir,windowsHide:true,maxBuffer:256*1024*1024,timeout:255000,
      });
      if (result.error) throw result.error;
      const log = result.stdout + result.stderr;
      assert.equal(result.status,0,log.slice(-1600));
      assert.doesNotMatch(log,/uncaptured|validation error|device lost|\[error\]/i);
      const device = log.match(/\[hybrid\] (.+), hardware ray queries: (true|false)/);
      assert.ok(device);
      adapter ||= device[1];
      assert.equal(adapter,device[1]);
      if (mode === "hybrid" && process.argv.includes("--require-rt")) {
        assert.equal(device[2],"true");
        assert.match(log,/\[log\] entry .*"active":true/);
      }
      return log;
    };
    const gpu = run("--gpu-profile");
    const points = Array.from(gpu.matchAll(/^\[gpu-profile\] (\{[^\n]+\})/gm),m=>JSON.parse(m[1]) as Sample);
    assert.equal(points.length,frames,"incomplete GPU timestamp coverage");
    const device = points.slice(warmup,-1);
    device.forEach((s,i)=>assert.ok(s.frame === warmup+i && s.ns && s.ns > 0,"invalid GPU sample"));
    const present:number[] = [];
    const parts:number[][] = [];
    let swapchain:string|undefined;
    let acquire:Acquire[]|undefined;
    if (window) {
      const log = run("--window-bench");
      const us:number[] = JSON.parse(log.match(/\[present-us\] (\[[^\n]+\])/)![1]);
      assert.equal(us.length,frames,"incomplete present loop");
      present.push(...us.slice(warmup,-1).map(n=>n/1000));
      const detail = log.match(/\[present-parts-us\] (\[[^\n]+\])/);
      if (detail) {
        const raw:number[][] = JSON.parse(detail[1]);
        assert.equal(raw.length,us.length);
        raw.forEach((row,i)=>{
          assert.equal(row.length,stages.length);
          assert.equal(row.reduce((a,b)=>a+b,0),us[i]);
        });
        parts.push(...raw.slice(warmup,-1).map(row=>row.map(n=>n/1000)));
      }
      const attempts = log.match(/\[acquire-attempts\] (\[[^\n]+\])/);
      if (attempts) {
        const rows: number[][] = JSON.parse(attempts[1]);
        assert.equal(rows.length, us.length);
        acquire = rows.slice(warmup,-1).map(([count, longestUs]) => ({
          attempts: count, longestAttemptMs: longestUs / 1000,
        }));
      }
      swapchain = log.match(/\[swapchain\] (.+)/)?.[1];
    }
    samples.push({trial,mode,device,present,parts,acquire,swapchain});
    console.log("[timing]",mode,trial+1,"GPU p50",times(device.map(d=>d.ns!/1e6)).p50,"ms",swapchain ?? "");
  }
  const results = modes.map(mode=>{
    const group=samples.filter(s=>s.mode===mode);
    const device=group.flatMap(r=>r.device);
    const present=group.flatMap(r=>r.present);
    const parts=group.flatMap(r=>r.parts);
    const intervalsMs = window ? times(present) : undefined;
    // The slowest callback and the longest acquire need not happen in the
    // same frame. Keep the actual breakdown of the peak present interval.
    const peak = intervalsMs ? present.indexOf(intervalsMs.max) : -1;
    const worstFrame = peak < 0 ? undefined : {
      trial: group[Math.floor(peak / measured)].trial,
      frame: warmup + peak % measured,
      ms: present[peak],
      acquire: group[Math.floor(peak / measured)].acquire?.[peak % measured],
      stages: parts.length === present.length
        ? Object.fromEntries(stages.map((name, i) => [name, parts[peak][i]])) : undefined,
    };
    const windowStages = parts.length ? Object.fromEntries(stages.map((name,i)=>[name,times(parts.map(p=>p[i]))])) : undefined;
    const passes = device.map(sample=>{
      const costs = new Map<string,number>();
      for (const p of sample.passes) {
        if (p.ns === null) continue;
        const name = p.labels.find(l=>l.startsWith("ThreeRT") || l.startsWith("tslv_")) ?? p.kind;
        const bucket = name.startsWith("tslv_") ? "vertex deformation" : name;
        costs.set(bucket,(costs.get(bucket) ?? 0)+p.ns/1e6);
      }
      return costs;
    });
    const keys = new Set(passes.flatMap(p=>[...p.keys()]));
    const intervals = Object.fromEntries([...keys].map(k=>[k,times(passes.map(p=>p.get(k) ?? 0))]));
    const result = {mode,gpu:times(device.map(d=>d.ns!/1e6)),intervals,
      ...(intervalsMs && {present:intervalsMs,fps:1000/intervalsMs.mean,windowStages,worstFrame})};
    console.log("[timing]",mode,result.gpu,result.present,result.fps);
    if (worstFrame) console.log("[timing]",mode,"slowest present",worstFrame);
    return result;
  });
  writeFileSync(join(dir,"app-timings.json"),JSON.stringify({adapter,size,warmup,measured,trials:2,presentMode,
    stages, unit:"Milliseconds except raw GPU ns. Intervals can overlap. Present intervals use a separate run.",results,samples}));
}
