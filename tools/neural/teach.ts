// From a three.js scene to the network that shades it: draws its views in Chrome, path traces the same ones in Blender, trains,
// and says how much closer to the path tracer the network comes than three.js.
//
//   node tools/neural/teach.ts examples/jade/scene.ts out/jade [--views 200] [--test 12] [--minutes 30] [--size 1280x720]
//        [--samples 128] [--start other.neural] [--blender more.py] [--python .venv/bin/python] [--only draw,trace,train,check]
//
// The module's default export is a `Lesson` (packages/three/src/neural/lesson.ts). What is there already is not made again, so a
// run that was stopped goes on, and more --views add to those before. CHROME and BLENDER say where the two are.
import { build } from "esbuild";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const here = import.meta.dirname, repo = resolve(here, "../..");
const { values: o, positionals: [module, folder] } = parseArgs({ allowPositionals: true, options: {
  views: { type: "string", default: "200" }, test: { type: "string", default: "12" }, minutes: { type: "string", default: "30" }, size: { type: "string", default: "1280x720" },
  samples: { type: "string", default: "128" }, start: { type: "string" }, blender: { type: "string" }, python: { type: "string", default: "python3" }, only: { type: "string", default: "draw,trace,train,check" },
} });
if (!module || !folder) { console.error("node tools/neural/teach.ts <scene.ts> <folder> [options]: see the top of the file"); process.exit(1); }
const [width, height] = o.size.split("x").map(Number) as [number, number], steps = new Set(o.only.split(",")), work = resolve(folder), name = basename(work);
if (!width || !height || width % 64 || height % 4) { console.error("--size: the width is a multiple of 64 and the height one of 4"); process.exit(1); }
const sets = { train: Number(o.views), test: Number(o.test) }, file = (set: string, id: number, kind: string) => join(work, "pairs", set, String(id).padStart(5, "0") + kind);
for (const set of Object.keys(sets)) mkdirSync(join(work, "pairs", set), { recursive: true });
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BLENDER = process.env.BLENDER ?? "/Applications/Blender.app/Contents/MacOS/Blender";

const run = (command: string, args: string[], quiet?: RegExp) => new Promise<void>((done, fail) => {
  const p = spawn(command, args, { stdio: ["ignore", quiet ? "pipe" : "inherit", "inherit"] });
  p.stdout?.on("data", (d: Buffer) => { for (const line of String(d).split("\n")) if (quiet!.test(line)) console.log(line); });
  p.on("error", fail).on("exit", code => code ? fail(Error(`${basename(command)} stopped with ${code}`)) : done());
});
const bodyOf = async (q: IncomingMessage) => { const parts: Buffer[] = []; for await (const p of q) parts.push(p as Buffer); return Buffer.concat(parts); };
/** numpy's file format. */
function npy(type: string, shape: number[], data: Buffer) {
  const text = `{'descr': '${type}', 'fortran_order': False, 'shape': (${shape.join(", ")}), }`, head = Buffer.alloc(Math.ceil((text.length + 11) / 64) * 64, " ");
  head.write("\x93NUMPY\x01\x00", 0, "latin1"); head.writeUInt16LE(head.length - 10, 8); head.write(text, 10); head.write("\n", head.length - 1);
  return Buffer.concat([head, data]);
}

async function draw() {
  const views = Object.entries(sets).flatMap(([set, count]) => Array.from({ length: count }, (_, id) => ({ set, id, seed: (set === "test" ? 1e6 : 0) + id * 7919 + 1 })))
    .filter(v => !existsSync(file(v.set, v.id, ".json")));
  if (!views.length) return;
  const at = dirname(resolve(module!)), profile = mkdtempSync(join(tmpdir(), "threert-neural-")), t = Date.now();
  const { outputFiles: [script] } = await build({
    stdin: { contents: `import lesson from ${JSON.stringify(resolve(module!))}; import { run } from ${JSON.stringify(join(here, "pupil.ts"))};
      const say = (k, e) => fetch("/" + k, { method: "POST", body: String(e?.stack ?? e) }), warn = console.warn; console.warn = (...a) => { warn(...a); say("warned", a.join(" ")); };
      run(lesson).catch(e => say("failed", e));`, resolveDir: repo, loader: "ts" },
    bundle: true, format: "esm", platform: "browser", target: "es2022", write: false, nodePaths: [join(repo, "node_modules")], logLevel: "warning",
  });
  await new Promise<void>((done, fail) => {
    let drawn = 0;
    const server = createServer(async (q, r) => {
      const path = decodeURIComponent(new URL(q.url!, "http://x").pathname), [, kind, set, id] = path.split("/") as [string, string, string, string];
      if (q.method === "GET") {
        if (path === "/") return void r.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><meta charset="utf-8"><body><script type="module" src="/lesson.js"></script>');
        if (path === "/lesson.js") return void r.writeHead(200, { "content-type": "text/javascript" }).end(script!.text);
        if (path === "/job") return void r.end(JSON.stringify({ width, height, views }));
        const asset = join(at, path);   // what the scene loads, from beside its module
        if (relative(at, asset).startsWith("..") || !existsSync(asset) || !statSync(asset).isFile()) return void r.writeHead(404).end();
        return void createReadStream(asset).pipe(r);
      }
      const body = await bodyOf(q);
      if (kind === "failed") end(Error(String(body)));
      else if (kind === "done") end();
      else if (kind === "warned") { if (!/^THREE\.(GLTFExporter|TSL)/.test(String(body))) console.warn("  " + body); }
      else if (kind === "scene") writeFileSync(join(work, "scene.glb"), body);
      else if (kind === "layout" || kind === "cycles") writeFileSync(join(work, kind + ".json"), body);
      else if (!(set in sets) || !/^\d+$/.test(id)) return void r.writeHead(400).end();
      else if (kind === "tensor") writeFileSync(file(set, +id, ".npy"), npy("<f2", [body.length / (width * height / 8), height / 4, width / 4], body));
      else if (kind === "albedo") {
        const planes = Buffer.alloc(width * height * 3);
        for (let i = 0; i < width * height; i++) for (let c = 0; c < 3; c++) planes[c * width * height + i] = body[i * 4 + c]!;
        writeFileSync(file(set, +id, ".albedo.npy"), npy("|u1", [3, height, width], planes));
      } else if (kind === "plain") writeFileSync(file(set, +id, ".plain.npy"), npy("<f2", [height, width, 4], body));
      else if (kind === "view") { writeFileSync(file(set, +id, ".json"), body); drawn++; }
      r.end();
    });
    let chrome: ReturnType<typeof spawn> | undefined;
    const end = (e?: Error) => {
      chrome?.kill(); server.close(); server.closeAllConnections();
      setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500);
      if (e) fail(e); else { console.log(`drew ${drawn} views in ${((Date.now() - t) / 1000).toFixed(0)} s`); done(); }
    };
    server.listen(0, "127.0.0.1", () => {
      chrome = spawn(CHROME, ["--headless=new", "--no-first-run", "--enable-gpu", "--enable-unsafe-webgpu", `--user-data-dir=${profile}`, `http://127.0.0.1:${(server.address() as { port: number }).port}/`], { stdio: "ignore" });
      chrome.on("error", end);
    });
  });
}

const pairs = join(work, "pairs"), net = join(work, "net.pt"), python = (script: string, ...args: string[]) => run(o.python, [join(here, script), ...args]);
if (steps.has("draw")) await draw();
// (`train` reads the pairs there are, so the last views to be traced are those that only tell how good it became.)
if (steps.has("trace")) await run(BLENDER, ["-b", "--python-exit-code", "1", "-P", join(here, "trace.py"), "--", work, String(width), String(height), o.samples, ...o.blender ? [resolve(o.blender)] : []], /^(traced|Error|Traceback|  File|\w*Error)/);
if (steps.has("train")) {
  await python("train.py", pairs, net, "--minutes", o.minutes, "--layout", join(work, "layout.json"), ...o.start ? ["--start", o.start] : []);
  await python("export.py", net, join(work, "layout.json"), join(work, name + ".neural"), "--name", name, "--size", o.size);
}
if (steps.has("check")) await python("check.py", work);
