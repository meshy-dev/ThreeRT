// Opt-in developer smoke. Uses a fresh profile with no credentials. The default only
// uses synthetic shader fixtures. --live opens the installed single-player games.
// --live --rapid --check-batch-pixels checks only the anatomy scene, in memory.
// --live --rapid --check-lod-pixels compares the full and reduced geometry for selected games.
// --live --rapid --check-anatomy follows animated surfaces through step three.
import {readSources, type Hosted as Game} from "../sources.ts";
import {entriesLock, readPlan} from "../../tools/plan-cache.ts";
import { chromium, type Browser } from "playwright-core";
import { build } from "esbuild";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { applyPlan, type Modules } from "../../runtime/modules.ts";
import { versionOf } from "../discover.ts";

async function bundle(source: string) {
  const result = await build({
    stdin: { contents: source, resolveDir: import.meta.dirname },
    bundle: true, write: false, format: "iife", target: "es2020",
  });
  return result.outputFiles[0].text;
}
const engine = await bundle(
  'import "../../runtime/three.ts"; import {installRenderer as configure} from "../../runtime/renderer.ts";' +
  'import {installProfileBridge} from "../../runtime/profile.ts";' +
  'import {materialStats} from "../../runtime/materials.ts"; import {lodStats} from "../../runtime/lod.ts";' +
  'function installRenderer(post) {installProfileBridge(globalThis, post); configure(post);}' +
  'import {checkDetail} from "./detail.ts";' +
  'Object.assign(globalThis,{materialStats,installRenderer,lodStats,checkDetail})'
);
const instrumentation = await bundle('import "../../bench/reference.ts"; import "../pad.ts";');
const resolution = Number(process.argv.find(v => v.startsWith("--height="))?.split("=")[1] ?? 720);
assert.ok([540, 720, 900, 1080].includes(resolution));
const fixed = !process.argv.includes("--adaptive");
const webglReference = process.argv.includes("--webgl-reference");
const presets = ["mobile", "rapid", "lod"].filter(v => process.argv.includes("--" + v));
assert.ok(presets.length <= 1, "Select only one detail preset");
const detailPreset = presets[0];
const anatomy = process.argv.includes("--check-anatomy");
const checks = ["batch","lod"].filter(v => process.argv.includes("--check-" + v + "-pixels"));
assert.ok(checks.length <= 1, "Run the batch and LOD comparisons separately");
const compare = checks[0] ?? null;
if (anatomy) assert.ok(process.argv.includes("--live") && detailPreset==="rapid" &&
  !compare && !webglReference && !process.argv.includes("--both"),
  "Use --live --rapid --check-anatomy separately from renderer comparisons");
if (compare) assert.ok(process.argv.includes("--live") && fixed && resolution === 720 && detailPreset,
  "Use --live and a fixed 720p detail preset");
if (compare === "batch") assert.ok(["rapid","mobile"].includes(detailPreset), "Batching requires --rapid or --mobile");

// Separate probe for workload size, never installed when measuring timings.
// Count what these same draws, including instances and shadows, would submit
// with the source indices. The active state excludes menus and initial loads.
function inspectDetail(compare: string | null, anatomy: boolean) {
  const g = globalThis as any;
  const motion = {surfaces:0,active:0,seconds:0,maxMotion:0,radiusError:0,axisError:0,normalError:0};
  const states = new Map<number,{second:number; active:boolean}>();
  // Sample each second of the actual timeline. An axis-angle rotation must
  // preserve the distance to its hinge, up to quantization and Float32 error.
  function checkSurface(geometry:any) {
    const a=geometry.attributes;
    if (!a._axis || !a._theta || !a._hinge) return;
    const elapsed=document.querySelector(".ent .tl .row2")?.textContent?.match(/(\d+):(\d+)\s*\//);
    if (!elapsed) return;
    const second=Number(elapsed[1])*60+Number(elapsed[2]);
    const state=states.get(geometry.id)??{second:-1,active:false};
    if (state.second===second) return;
    state.second=second;
    states.set(geometry.id,state);
    motion.surfaces=states.size;
    motion.seconds=Math.max(motion.seconds,second);
    const count=a.position.count;
    for(const attr of [a.position,a.normal,a.rest,a._hinge,a._axis,a._theta]){
      const size=attr===a._theta?1:3;
      if (!(attr?.array instanceof Float32Array) || attr.array.length!==count*size ||
          attr.normalized || attr.itemSize!==size) throw Error("Unexpected animation channel layout");
    }
    const pos=a.position.array,rest=a.rest.array,hinge=a._hinge.array,axis=a._axis.array,n=a.normal.array;
    for(let i=0;i<count*3;i+=3){
      const radius=(v:any)=>Math.hypot(v[i]-hinge[i],v[i+1]-hinge[i+1],v[i+2]-hinge[i+2]);
      const length=(v:any)=>Math.hypot(v[i],v[i+1],v[i+2]);
      const moved=Math.hypot(pos[i]-rest[i],pos[i+1]-rest[i+1],pos[i+2]-rest[i+2]);
      if(!state.active && moved>.001){motion.active++;state.active=true;}
      motion.maxMotion=Math.max(motion.maxMotion,moved);
      motion.radiusError=Math.max(motion.radiusError,Math.abs(radius(pos)-radius(rest)));
      motion.axisError=Math.max(motion.axisError,Math.abs(length(axis)-1));
      motion.normalError=Math.max(motion.normalError,Math.abs(length(n)-1));
    }
  }
  const renderers = new Set<any>();
  const comparisons: Promise<unknown>[] = [];
  const active = { draws: 0, original: 0, submitted: 0 };
  const observe = (renderer: any, legacy = false) => {
    if (renderers.has(renderer)) return renderer;
    renderers.add(renderer);
    const draw = renderer.backend.draw;
    renderer.backend.draw = function(ro: any, ...args: any[]) {
      const { geometry, object, material } = ro;
      const counts = renderer.__comparing ?? active;
      if (!renderer.__comparing && g.__trial?.phase !== "active") return draw.call(this, ro, ...args);
      if (anatomy) checkSurface(geometry);
      counts.draws++;
      if (object.isMesh && !object.isBatchedMesh && !geometry.indirect && !material.wireframe) {
        const params = ro.getDrawParameters();
        if (params) {
          const count = geometry.__threeRTBatch ? g.batchSourceIndices(geometry, params.firstVertex, params.vertexCount) :
            ro.getIndex() === geometry.index ? params.vertexCount :
            geometry.index?.count ?? geometry.attributes.position.count;
          counts.original += count * params.instanceCount;
          counts.submitted += params.vertexCount * params.instanceCount;
        }
      }
      return draw.call(this, ro, ...args);
    };
    if (compare) {
      const check = () => g.checkDetail(renderer, comparisons, compare);
      if (legacy) renderer.init().then(check);
      else check();
    }
    return renderer;
  };
  const create = g.__threeRTCreateRenderer;
  const configure = g.__threeRTConfigure;
  g.__threeRTCreateRenderer = function(...args: any[]) { return observe(new create(...args), true); };
  g.__threeRTConfigure = (renderer: any) => observe(configure(renderer));
  g.__detail = async () => ({
    ...active, savedPercent: Math.round(1000 * (1 - active.submitted / active.original)) / 10,
    renderers: [...renderers].map(g.lodStats),
    batches: [...renderers].map(g.batchStats).filter(Boolean),
    motion: anatomy ? motion : undefined,
    checks: compare ? await Promise.all(comparisons) : undefined,
  });
}

async function pixels(browser: Browser) {
  const page = await browser.newPage();
  await page.route("**/*", r => r.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto("https://threert.test/");
  await page.addScriptTag({ content: engine });
  const result = await page.evaluate(async () => {
    const g = globalThis as any;
    const T = g.THREE;
    g.installRenderer();
    const r = new g.__threeRTCreateRenderer({ antialias: false });
    r.setSize(16, 16);
    await r.init();
    const device = r.backend.device;
    device.pushErrorScope("validation");
    const scene = new T.Scene();
    const camera = new T.Camera();
    const src = new T.RenderTarget(16, 16);
    const dst = src.clone();
    const vertexShader = "varying vec2 v; void main(){v=uv;gl_Position=vec4(position.xy,0.,1.);}";
    const gradient = new T.ShaderMaterial({
      vertexShader,
      uniforms: { tint: { value: new T.Color(1, 1, 0) } },
      fragmentShader: "varying vec2 v;uniform vec3 tint;void main(){gl_FragColor=vec4(vec3(v,1.)*tint,.75);}",
    });
    const quad = new T.Mesh(new T.PlaneGeometry(2, 2), gradient);
    quad.frustumCulled = false;
    scene.add(quad);
    r.setRenderTarget(src);
    await r.compileAsync(scene, camera);
    r.render(scene, camera);
    const copy = new T.ShaderMaterial({
      vertexShader, uniforms: { source: { value: src.texture }, w: { value: 0 } },
      fragmentShader: [
        "uniform sampler2D source; uniform float w; varying vec2 v; void main(){",
        "vec4 filtered=texture2D(source,v);",
        "if(w<.01){gl_FragColor=texelFetch(source,ivec2(gl_FragCoord.xy),0);return;}",
        "gl_FragColor=vec4(mix(filtered.rgb,vec3(1.,0.,0.),w),filtered.a);}",
      ].join("\n"),
    });
    quad.material = copy;
    r.setRenderTarget(dst);
    r.render(scene, camera);
    const bottom = new Uint8Array(4);
    await r.readRenderTargetPixels(dst, 0, 0, 1, 1, bottom);
    const top = await r.readRenderTargetPixelsAsync(dst, 0, 0, 1, 1);
    copy.uniforms.source.value = dst.texture;
    copy.uniforms.w.value = .5;
    r.setRenderTarget(src);
    r.render(scene, camera);
    const mixed = await r.readRenderTargetPixelsAsync(src, 0, 0, 1, 1);
    const validation = (await device.popErrorScope())?.message;
    const stats = g.materialStats(r);
    r.dispose();
    return { top: [...top], bottom: [...bottom], mixed: [...mixed], stats, validation };
  });
  assert.equal(result.validation, undefined);
  assert.equal(result.stats.fallbacks, 0);
  const near = (pixels: number[], expected: number[]) =>
    assert.ok(pixels.every((v, i) => Math.abs(v - expected[i]) <= 2), JSON.stringify({ pixels, expected }));
  near(result.top, [8, 247, 0, 191]);
  near(result.bottom, [8, 8, 0, 191]);
  near(result.mixed, [131, 124, 0, 191]);
  console.log("WebGPU pixel orientation, readback, alpha and dynamic uniforms passed");
  await page.close();
}

type Revision = { modules: Modules; html: string };

// An actual website CSP may disallow a dynamic JS function. Keep it in force and
// load the identical plan output through the browser's regular ES module loader.
function moduleBody(source: string, plan: Modules[string]) {
  return "const __trtNS=Object.create(null),__trtMeta=import.meta," +
    "__trtLoad=async s=>(await import(new URL(s,import.meta.url))).default;\n" +
    "const __trtDeps=await Promise.all(" + JSON.stringify(plan.imports ?? []) + ".map(__trtLoad));\n" +
    applyPlan(source, plan) + "\nexport default __trtNS;";
}

async function live(browser: Browser, game: Game, revision: Revision, migrated: boolean) {
  versionOf(game.slug, game.playUrl);
  assert.ok(!game.roomRequired);
  const root = new URL(".", game.playUrl).href;
  const context = await browser.newContext({
    viewport: { width: 960, height: 540 }, hasTouch: true, isMobile: true,
    serviceWorkers: "block", acceptDownloads: false,
  });
  try {
    const boot = { game:migrated?{...game,revision}:game, resolution, fixed, seed: 71523, benchmark: true, warmup: 500,
      duration: anatomy ? 27000 : compare === "batch" ? 3900 : 1500,
      preset: migrated ? detailPreset : undefined };
    const errors: string[] = [];
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async route => {
      const req = route.request();
      const url = req.url();
      if (!url.startsWith(root) || req.method() !== "GET" || req.redirectedFrom()) return route.abort();
      const path = url.slice(root.length);
      const plan = revision.modules[path];
      const html = url === game.playUrl;
      if (!html && !plan) return req.resourceType() === "script" ? route.abort() : route.continue();
      // Match the catalog fetch. Asking specifically for text/html adds a CDN
      // analytics tag to the response and changes the pinned document digest.
      const response = await route.fetch({ maxRedirects: 0, headers: { ...req.headers(), accept: "*/*" } });
      const bytes = await response.body();
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== (html ? revision.html : plan.sha256)) {
        errors.push("Digest changed for " + path);
        return route.abort();
      }
      if (migrated && plan) {
        const body = moduleBody(new TextDecoder().decode(bytes), plan);
        return route.fulfill({ contentType: "text/javascript", body });
      }
      if (!migrated && fixed && path === game.entry) {
        const src = new TextDecoder().decode(bytes);
        const offset = plan.referenceOffset ?? -1;
        if (src[offset] !== "}") {
          errors.push("Invalid reference instrumentation offset");
          return route.abort();
        }
        const body = src.slice(0, offset) + ";globalThis.__referenceViewport(this);" + src.slice(offset);
        return route.fulfill({ contentType: "text/javascript", body });
      }
      return route.fulfill({ response, body: bytes });
    });
    const setup = "globalThis.__boot=" + JSON.stringify(boot) + ";\n" + instrumentation;
    const migrate = '\n' + engine + '\ninstallRenderer(m => console.log("TRT:" + JSON.stringify(m)));';
    const observe = detailPreset ? "\n(" + inspectDetail.toString() + ")(" + JSON.stringify(compare) + "," + anatomy + ");" : "";
    await context.addInitScript({ content: setup + (migrated ? migrate + observe : "") });
    // Exercise Three's original fallback on a browser without navigator.gpu.
    if (!migrated && webglReference) {
      await context.addInitScript(() => { Reflect.deleteProperty(Object.getPrototypeOf(navigator), "gpu"); });
    }
    await context.addInitScript(() => {
      const g = globalThis as any;
      g.trtErrors = [];
      if (!g.GPUAdapter) return;
      const request = g.GPUAdapter.prototype.requestDevice;
      g.GPUAdapter.prototype.requestDevice = async function (...args: any[]) {
        const device = await request.apply(this, args);
        device.addEventListener("uncapturederror", (e: any) => {
          if (g.trtErrors.length < 3) g.trtErrors.push(e.error.message.slice(0, 130));
        });
        return device;
      };
    });
    const page = await context.newPage();
    let complete!: (value: any) => void;
    const result = new Promise<any>(resolve => { complete = resolve; });
    let active = false;
    let fallbacks = 0;
    page.on("pageerror", e => { errors.push(e.message.slice(0, 130)); complete(null); });
    page.on("console", message => {
      const line = message.text();
      if (!line.startsWith("TRT:")) return;
      const event = JSON.parse(line.slice(4));
      if (event.type === "trial" && event.phase === "active") active = true;
      if (event.type === "materials") fallbacks = event.fallbacks;
      if (event.type === "error") { errors.push(event.message); complete(null); }
      if (event.type === "result") complete(event);
    });
    await page.goto(game.playUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
    const timeout = setTimeout(() => complete(null), 90000);
    const frame = await result;
    clearTimeout(timeout);
    errors.push(...await page.evaluate(() => (globalThis as any).trtErrors));
    assert.deepEqual(errors, []);
    assert.ok(active && frame?.intervals >= 2, "No confirmed play in " + game.shortTitle);
    assert.equal(fallbacks, 0);
    assert.equal(frame.backend, migrated || (!webglReference && game.renderer === "webgpu") ? "WebGPU" : "WebGL2");
    if (fixed) assert.deepEqual([frame.width, frame.height, frame.changedSize], [Math.round(resolution * 16 / 9), resolution, false]);
    console.log(game.shortTitle, migrated ? "ThreeRT plan" : "original", frame.backend, "active at", frame.width + "×" + frame.height);
    if (migrated && detailPreset) {
      const detail = await page.evaluate(() => (globalThis as any).__detail());
      console.log("Detail", JSON.stringify(detail));
      assert.ok(detail.renderers.length && detail.renderers.every((v: any) => v?.ready && !v.errors));
      assert.ok(detail.submitted > 0 && detail.original >= detail.submitted);
      assert.ok(detail.batches.every((v:any) => !v.failures));
      if (anatomy) {
        const m=detail.motion;
        assert.equal(m.surfaces,6);
        assert.ok(m.seconds>=20 && m.active>=2 && m.maxMotion>.01 && m.maxMotion<.4);
        assert.ok(m.radiusError<.00005 && m.axisError<.00005 && m.normalError<.001);
      }
      if (compare) {
        assert.ok(detail.checks.length > 0);
        assert.ok(detail.checks.every((v: any) => v.repeat.mean <= .5 && v.detail.mean < 4));
        for (const {before, after} of detail.checks) {
          assert.equal(before.original, after.original, "Source counts differ across comparison passes");
          assert.ok(before.original > 0 && after.submitted > 0, "No measurable geometry");
          if (compare === "lod") assert.equal(before.original, before.submitted, "Incomplete full-detail reference");
        }
        if (compare === "batch") {
          assert.ok(detail.batches.some((v:any) => v.groups > 0));
          assert.ok(detail.checks.length >= 2);
          for (const {before, after, detail: delta} of detail.checks) {
            assert.equal(before.submitted, after.submitted, "Batching changed the submitted index count");
            assert.ok(before.draws > after.draws * 3 && after.draws > 0, "Batching did not lower draw calls");
            assert.ok(delta.mean < .5 && delta.changedPercent < .5, "Batching changed the image");
          }
        }
      }
    }
  } finally {
    await context.close();
  }
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.TRT_CHROMIUM });
try {
  await pixels(browser);
  if (process.argv.includes("--live")) {
    const {hosted} = readSources();
    const lock = entriesLock(hosted);
    const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7);
    const gamesToRun = hosted.filter(g =>
      !g.roomRequired && (!only || g.slug === only || g.aliases?.includes(only)) &&
        (!(anatomy || compare === "batch") || g.aliases?.includes("anatomy")));
    assert.ok(gamesToRun.length, "No matching single-player workload");
    for (const game of gamesToRun) {
      const revision = readPlan(game,lock);
      if (process.argv.includes("--both") || webglReference) await live(browser, game, revision, false);
      await live(browser, game, revision, true);
    }
  }
} finally {
  await browser.close();
}
