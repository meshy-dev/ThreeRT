// Build a portable comparison with lossless images. Capture and analyze at
// the same camera times as bench-hybrid-reflections, with all probes off.
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { difference } from "./hybrid-pixels.ts";

const root = join(import.meta.dirname, "..");
const dir = join(root,"out/hybrid");
const work = resolve(process.env.THREERT_FILM_DIR || join(dir,"film"), "reflections");
const exe = join(dir, "threert-hybrid" + (process.platform === "win32" ? ".exe" : ""));
const analysis = process.argv.includes("--analyze");
const timingFile = join(dir,"reflection-timings.json");
assert.ok(existsSync(timingFile), "Run npm run bench:hybrid:reflections before comparing images");
const timings = JSON.parse(readFileSync(timingFile,"utf8"));
const { warmup, measured, size } = timings;
const modes: string[] = timings.modes, scenes: string[] = timings.scenes;
const frames = warmup + measured + 1;
const shot = (scene: string, mode: string, frame: number) =>
  join(work, scene + "-" + mode, String(frame).padStart(5,"0") + ".png");
const fetchRgb = (path: string) => sharp(path).removeAlpha().raw().toBuffer();
const stills = join(dir,"reflections");
mkdirSync(stills, { recursive: true });
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
assert.deepEqual([exe, join(dir,"runtime.js"), join(dir,"sample.js")].map(hash),timings.sha256, "Build changed after profiling");
const coverage = join(dir,"coverage");

if (!analysis) {
  for (const scene of scenes) for (const mode of modes) {
    const path = join(work, scene + "-" + mode);
    mkdirSync(path, { recursive: true });
    for (let i=0; i<frames; i++) {
      const file = shot(scene,mode,i);
      if (existsSync(file)) unlinkSync(file);
    }
    const args = ["--scene",scene, "--reflection-mode",mode, "--size",size, "--live", "--ray-scale", "0.5", "--upscaler", "off", "--bounces",String(timings.bounces),
      "--at",scene === "kaleido" ? "4.2" : "0", "--duration",String(frames / timings.fps), "--sequence",path,
      "--fps","1000", "--frames",String(frames), "--timeout","180"];
    const r = spawnSync(exe, args, { encoding: "utf8", timeout: 200_000, cwd: root, windowsHide: true, maxBuffer: 8 << 20 });
    const log = r.stdout + r.stderr;
    if (r.error) throw r.error;
    assert.equal(r.status,0,log.slice(-1200));
    assert.doesNotMatch(log, /uncaptured|device lost|validation error|\[error\]|reflection-counters/i);
    assert.ok(log.includes(timings.adapter + ", hardware ray queries: true"));
    const stats = [...log.matchAll(/\[log\] hybrid (\{.*\})/g)].map(m=>JSON.parse(m[1]));
    const last = stats.at(-1);
    assert.equal(last.reflectionMode,mode);
    assert.equal(last.reflectionHistory,mode !== "hardware");
    assert.equal(last.reflectionRayWidth + "x" + last.reflectionRayHeight,timings.raySize);
    for (let i=0; i<frames; i++) assert.ok(existsSync(shot(scene,mode,i)), "Missing capture " + i);
    console.log("captured",scene,mode,frames);
  }
  const result = spawnSync(process.execPath, [join(root,"tools/compare-hybrid-coverage.ts"),"--with-reuse"],
    { encoding: "utf8", timeout: 180_000, cwd: root, windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status,0,result.stderr + result.stdout.slice(-1500));
  writeFileSync(join(work,"source.json"),JSON.stringify(timings.sha256));
}
assert.deepEqual(JSON.parse(readFileSync(join(work,"source.json"),"utf8")),timings.sha256);
const rings = JSON.parse(readFileSync(join(coverage,"report.json"),"utf8"));
assert.deepEqual(rings.variants,modes.slice(1));
assert.equal(rings.adapter,timings.adapter);

// Measure display-space error in the uncompressed RGB data. The change in
// that error between successive frames includes real motion as well as noise.
function change(a: Buffer, ref: Buffer, last: Buffer, lastRef: Buffer) {
  let sum = 0;
  for (let i=0; i<a.length; i++) sum += Math.abs((a[i] - ref[i]) - (last[i] - lastRef[i]));
  return sum / a.length;
}
const images: Record<string,string> = {};
async function embed(id: string, file: string) {
  const bytes = await sharp(file).removeAlpha().webp({ lossless: true, effort: 2 }).toBuffer();
  images[id] = "data:image/webp;base64," + bytes.toString("base64");
}
const quality: object[] = [];
const raw: object[] = [];
for (const scene of scenes) {
  const stats = modes.map(() => [] as { mae: number; over16: number; change: number }[]);
  let previous: Buffer[] = [];
  for (let i=warmup-1; i<frames-1; i++) {
    const current = await Promise.all(modes.map(m=>fetchRgb(shot(scene,m,i))));
    assert.equal(current[0].length,1920*1080*3);
    if (previous.length) for (let m=1; m<modes.length; m++) {
      stats[m].push({ ...difference(current[m],current[0]), change:change(current[m],current[0],previous[m],previous[0]) });
    }
    previous = current;
  }
  for (const [m,mode] of modes.entries()) {
    const key = scene + "-" + mode;
    const file = shot(scene,mode,frames-2);
    copyFileSync(file,join(stills,key+".png"));
    await embed(key,file);
    if (!m) continue;
    const values = stats[m];
    assert.equal(values.length,measured);
    const mean = (k: keyof typeof values[number]) => values.reduce((a,s)=>a+s[k],0)/measured;
    raw.push({ scene, mode, values });
    const summary = { scene, mode, mae:mean("mae"), over16:mean("over16"), change:mean("change"),
      last:values.at(-1), peak:Math.max(...values.map(s=>s.mae)) };
    quality.push(summary);
    console.log("display error", JSON.stringify(summary));
  }
}
const ringModes = ["ssr","rt",...rings.variants];
for (const pose of rings.poses) for (const mode of ringModes) {
  const key = pose + "-" + mode;
  await embed(key, join(coverage,key+".png"));
}
const result = { timings, quality, rings, stillIndex:frames-2 };
writeFileSync(join(dir,"reflection-quality.json"),JSON.stringify({ ...result, raw },null,2));
const template = readFileSync(join(root,"webgpu/sample/reflections.html"),"utf8");
writeFileSync(join(dir,"reflections.html"),template.replace("__DATA__",()=>JSON.stringify({ ...result, images })));
console.log("Offline comparison",join(dir,"reflections.html"));
