// Opt-in developer smoke. Uses a fresh profile with no credentials. The default only
// uses synthetic shader fixtures. --live opens the installed single-player games.
// --live --rapid --check-batch-pixels checks projects with declared batching.
// --live --rapid --check-lod-pixels compares the full and reduced geometry for selected games.
import { portablePixels } from "./optimizer.ts";
import {readSources, type Hosted as Game} from "../sources.ts";
import {entriesLock, readPlan, type Revision} from "../../tools/plan-cache.ts";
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
// A guest-driven trial registers against the same host API on the reference
// path. Keep its own renderer and shaders, even when comparing both paths.
const guestRegistration = await bundle('import {installProfileBridge} from "../../runtime/profile.ts"; installProfileBridge(globalThis, () => {});');
const resolution = Number(process.argv.find(v => v.startsWith("--height="))?.split("=")[1] ?? 720);
assert.ok([540, 720, 900, 1080].includes(resolution));
const fixed = !process.argv.includes("--adaptive");
const webglReference = process.argv.includes("--webgl-reference");
const presets = ["mobile", "rapid", "lod"].filter(v => process.argv.includes("--" + v));
assert.ok(presets.length <= 1, "Select only one detail preset");
const detailPreset = presets[0];
for (const option of process.argv.filter(v=>v.startsWith("--check-")))
  assert.ok(["--check-batch-pixels","--check-lod-pixels"].includes(option), "Unknown comparison option "+option);
const checks = ["batch","lod"].filter(v => process.argv.includes("--check-" + v + "-pixels"));
assert.ok(checks.length <= 1, "Run the batch and LOD comparisons separately");
const compare = checks[0] ?? null;
if (compare) assert.ok(process.argv.includes("--live") && fixed && resolution === 720 && detailPreset,
  "Use --live and a fixed 720p detail preset");
if (compare === "batch") assert.ok(["rapid","mobile"].includes(detailPreset), "Batching requires --rapid or --mobile");

// Separate probe for workload size, never installed when measuring timings.
// Count what these same draws, including instances and shadows, would submit
// with the source indices. The active state excludes menus and initial loads.
function inspectDetail(compare: string | null) {
  const g = globalThis as any;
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
    const vertexShader = "varying vec2 v; void coords(){v=uv;} void main(){coords();gl_Position=vec4(position.xy,0.,1.);}";
    const gradient = new T.ShaderMaterial({
      vertexShader,
      uniforms: { tint: { value: new T.Color(1, 1, 0) } },
      fragmentShader: [
        "varying vec2 v; uniform vec3 tint;",
        "void fill(inout vec2 pair){pair=vec2(0.,.75);}",
        "vec2 selectUV(vec2 s){return s;} vec2 selectUV(vec3 s){return s.xy;}",
        "void main(){vec2 p=v; vec4 color=vec4(vec3(selectUV(p),1.)*tint,0.);",
        "fill(color.zw); gl_FragColor=color;}",
      ].join("\n"),
    });
    const quad = new T.Mesh(new T.PlaneGeometry(2, 2), gradient);
    quad.frustumCulled = false;
    scene.add(quad);
    r.setRenderTarget(src);
    await r.compileAsync(scene, camera);
    r.render(scene, camera);
    const gl = r.getContext();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, r.properties.get(src).__webglFramebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, r.properties.get(dst).__webglFramebuffer);
    gl.blitFramebuffer(0, 0, 16, 16, 0, 0, 16, 16, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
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
    // The translated shader must see a zero -> nonzero -> zero weight change
    // without a recompile. Exercise both accumulator outputs, a varying read
    // and both sides of a long, dependent fragment branch.
    const weights = Array.from({length: 12}, () => new T.Vector4());
    const masked = new T.ShaderMaterial({
      uniforms: {weights: {value: weights}, amount: {value: 0}},
      vertexShader: [
        "uniform vec4 weights[12]; varying vec2 sums;",
        "void main(){ vec2 total=vec2(.125, .25); float cap=0.;",
        "for(int i=0;i<12;i++){vec4 q=weights[i];float k=length(position.xy)*.70710678*q.y;",
        "if(k>0.){total+=q.xz*k;cap=max(cap,k);}}",
        "sums=vec2(total.x+cap,total.y);gl_Position=vec4(position.xy,0.,1.);}",
      ].join("\n"),
      fragmentShader: [
        "varying vec2 sums;uniform float amount;void main(){",
        "vec2 v=sums;float a=.125;if(amount>.5){",
        "for(int j=0;j<12;j++){if(v.x>.1)v.y+=.015625;else v.y+=.03125;}",
        "a=v.x;v.x*=.5;}else{a=.75;}gl_FragColor=vec4(v,a,1.);}",
      ].join("\n"),
    });
    quad.material = masked;
    const states: number[][] = [];
    for (const value of [0, .25, 0, -.25]) {
      weights[10].set(.5,value,1,0);
      masked.uniforms.amount.value = value === 0 ? 0 : 1;
      r.render(scene, camera);
      states.push([...(await r.readRenderTargetPixelsAsync(src, 0, 0, 1, 1))]);
    }
    // A GL final pass that already writes display values should keep its
    // midtones. Compare a real presentation pixel, not an offscreen target.
    const finalQuad = new T.ShaderMaterial({
      vertexShader, uniforms: { source: { value: dst.texture } },
      fragmentShader: [
        "uniform sampler2D source; varying vec2 v;",
        "void main(){float c=texture2D(source, v).r;",
        "gl_FragColor=vec4(c,.25,.5,1.);}",
      ].join("\n"),
    });
    quad.material = finalQuad;
    r.setRenderTarget(null);
    const saved = r.outputColorSpace;
    r.render(scene, new T.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    const probe = document.createElement('canvas').getContext('2d')!;
    probe.drawImage(r.domElement, 0, 0);
    const display = [...probe.getImageData(0, 0, 1, 1).data];
    const restored = saved === r.outputColorSpace;
    const validation = (await device.popErrorScope())?.message;
    const stats = g.materialStats(r);
    r.dispose();
    return { top: [...top], bottom: [...bottom], mixed: [...mixed], states, stats, validation, display, restored };
  });
  assert.equal(result.validation, undefined);
  assert.equal(result.stats.fallbacks, 0);
  const near = (pixels: number[], expected: number[]) =>
    assert.ok(pixels.every((v, i) => Math.abs(v - expected[i]) <= 2), JSON.stringify({ pixels, expected }));
  near(result.display, [8, 64, 128, 255]);
  assert.equal(result.restored, true);
  near(result.top, [8, 247, 0, 191]);
  near(result.bottom, [8, 8, 0, 191]);
  near(result.mixed, [131, 124, 0, 191]);
  near(result.states[0], [32, 64, 191, 255]);
  near(result.states[1], [64, 175, 128, 255]);
  near(result.states[2], result.states[0]);
  near(result.states[3], [16, 112, 32, 255]);
  console.log("WebGPU pixel orientation, readback, display transfer, alpha, guarded loops and dynamic uniforms passed");
  await page.close();
}


// An actual website CSP may disallow a dynamic JS function. Keep it in force and
// load the identical plan output through the browser's regular ES module loader.
function moduleBody(source: string, plan: Modules[string]) {
  return "const __trtNS=Object.create(null),__trtMeta=import.meta," +
    "__trtLoad=async s=>(await import(s)).default;\n" +
    "const __trtDeps=await Promise.all(" + JSON.stringify(plan.imports ?? []) + ".map(__trtLoad));\n" +
    applyPlan(source, plan) + "\nexport default __trtNS;";
}

async function live(browser: Browser, game: Game, revision: Revision, migrated: boolean) {
  const firstParty=/^https:\/\/threert\.dev\/games\/([a-z0-9-]+)\/v[0-9]+\/index\.html$/.exec(game.playUrl);
  if(firstParty)assert.equal(firstParty[1],game.slug);
  else versionOf(game.slug,game.playUrl);
  assert.ok(!game.roomRequired);
  const root = new URL(".", game.playUrl).href;
  const context = await browser.newContext({
    viewport: { width: 960, height: 540 }, hasTouch: true, isMobile: true,
    serviceWorkers: "block", acceptDownloads: false,
  });
  try {
    const boot = { game:migrated?{...game,revision}:game, resolution, fixed, seed: 71523, benchmark: true, warmup: 500,
      duration: compare === "batch" ? 3900 : 1500,
      preset: migrated ? detailPreset : undefined };
    const errors: string[] = [];
    await context.routeWebSocket("**/*", socket => socket.close());
    await context.route("**/*", async route => {
      const req = route.request();
      const url = req.url();
      if (new URL(url).origin !== new URL(root).origin || req.method() !== "GET" || req.redirectedFrom()) return route.abort();
      const path = url.startsWith(root) ? url.slice(root.length) : url.slice(new URL(root).origin.length);
      const plan = Object.hasOwn(revision.modules, path) ? revision.modules[path] : undefined;
      const pageFile = revision.files && Object.hasOwn(revision.files, path) ? revision.files[path] : undefined;
      if (!url.startsWith(root) && !plan) return route.abort();
      const html = url === game.playUrl;
      if (req.resourceType() === "script" && !plan && pageFile?.kind !== "script" && pageFile?.kind !== "worker") return route.abort();
      if (!html && !plan && !pageFile) return route.continue();
      // Match the catalog fetch. Asking specifically for text/html adds a CDN
      // analytics tag to the response and changes the pinned document digest.
      const response = await route.fetch({ maxRedirects: 0, headers: { ...req.headers(), accept: "*/*" } });
      const bytes = await response.body();
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== (html ? revision.html : plan?.sha256 ?? pageFile?.sha256)) {
        errors.push("Digest changed for " + path);
        return route.abort();
      }
      if (migrated && plan) {
        const body = moduleBody(new TextDecoder().decode(bytes), plan);
        return route.fulfill({ contentType: "text/javascript", body });
      }
      if (!migrated && fixed && plan?.referenceOffset !== undefined) {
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
    const observe = detailPreset ? "\n(" + inspectDetail.toString() + ")(" + JSON.stringify(compare) + ");" : "";
    await context.addInitScript({ content: setup + (migrated ? migrate + observe : game.guestTrial ? guestRegistration : "") });
    // Exercise Three's original fallback on a browser without navigator.gpu.
    if (!migrated && webglReference) {
      await context.addInitScript(() => { Reflect.deleteProperty(Object.getPrototypeOf(navigator), "gpu"); });
    }
    await context.addInitScript((migrated: boolean) => {
      const g = globalThis as any;
      g.trtErrors = [];
      if (!g.GPUAdapter) return;
      const request = g.GPUAdapter.prototype.requestDevice;
      g.GPUAdapter.prototype.requestDevice = async function (...args: any[]) {
        // The native WGPU adapter exposes its sampled-texture and sampler
        // counts. Match those limits on migrated browser runs as well.
        if (migrated) {
          const descriptor = args[0] ?? {};
          args[0] = { ...descriptor, requiredLimits: {
            maxSampledTexturesPerShaderStage: this.limits.maxSampledTexturesPerShaderStage,
            maxSamplersPerShaderStage: this.limits.maxSamplersPerShaderStage,
            ...descriptor.requiredLimits,
          } };
        }
        const device = await request.apply(this, args);
        device.addEventListener("uncapturederror", (e: any) => {
          if (g.trtErrors.length < 3) g.trtErrors.push(e.error.message.slice(0, 130));
        });
        return device;
      };
    }, migrated);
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
  await portablePixels(browser);
  if (process.argv.includes("--live")) {
    const {hosted} = readSources();
    const lock = entriesLock(hosted);
    const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7);
    const gamesToRun = hosted.filter(g =>
      !g.roomRequired && (!only || g.slug === only || g.aliases?.includes(only)) &&
        (compare !== "batch" || g.quality?.gpu?.some((step:any)=>step.staticBatching)));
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
