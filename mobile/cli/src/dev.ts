// threert dev: serve the project to ThreeRT Go on a phone on the same network.
//
//   GET /app.js                       the bundle (rebuilt on every change)
//   GET /app.pak, /slots.json         a PocketJS app's pack and font slots
//   GET /<asset>                      the project's assets directory
//   GET /__threert/manifest.json      { name, id, version, ui, build }
//   WS  /__threert/ws                 the page's console and errors in, "reload" out
//
// The QR code is `threert://<lan ip>:<port>`: the phone's Camera opens it in ThreeRT Go.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, watch } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import type { Duplex } from "node:stream";
import { appBuildOptions, esbuild } from "./bundle.ts";
import { bold, cyan, dim, done, green, kib, magenta, red, step, warn, yellow } from "./log.ts";
import type { Project } from "./project.ts";

const require = createRequire(import.meta.url);

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".html": "text/html; charset=utf-8", ".css": "text/css",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".bin": "application/octet-stream", ".wasm": "application/wasm",
  ".ktx2": "image/ktx2", ".hdr": "image/vnd.radiance", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".m4a": "audio/mp4",
};

/** the machine's LAN addresses, Wi-Fi/Ethernet first */
export function lanAddresses(): string[] {
  const out: { a: string; rank: number }[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      const rank = /^en\d/.test(name) ? 0 : /^(utun|bridge|vmnet|vnic|docker)/.test(name) ? 2 : 1;
      out.push({ a: i.address, rank });
    }
  }
  return out.sort((x, y) => x.rank - y.rank).map((x) => x.a);
}

/** a QR code drawn with half blocks: two modules per character cell */
function qr(text: string): string {
  const qrcode = require("qrcode-generator");
  const q = qrcode(0, "L");
  q.addData(text);
  q.make();
  const n = q.getModuleCount(), m = 2;
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && q.isDark(r, c);
  const lines: string[] = [];
  for (let r = -m; r < n + m; r += 2) {
    let line = "  ";
    for (let c = -m; c < n + m; c++) {
      const top = dark(r, c), bottom = dark(r + 1, c);
      // light modules are drawn: the terminal's background is usually dark
      line += top && bottom ? " " : top ? "▄" : bottom ? "▀" : "█";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- a small WebSocket server (text frames)

class Socket {
  private buf = Buffer.alloc(0);
  closed = false;
  private s: Duplex;
  private onText: (t: string) => void;
  private onClose: () => void;
  constructor(s: Duplex, onText: (t: string) => void, onClose: () => void) {
    this.s = s; this.onText = onText; this.onClose = onClose;
    s.on("data", (d: Buffer) => this.data(d));
    s.on("close", () => this.close());
    s.on("error", () => this.close());
  }
  private data(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const op = this.buf[0] & 15, masked = this.buf[1] & 128;
      let len = this.buf[1] & 127, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const mask = masked ? this.buf.subarray(off, off + 4) : null;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + len);
      if (op === 1) this.onText(payload.toString("utf8"));
      else if (op === 8) { this.close(); return; }
      else if (op === 9) this.frame(10, payload);
    }
  }
  private frame(op: number, payload: Buffer) {
    if (this.closed) return;
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    this.s.write(Buffer.concat([head, payload]));
  }
  send(text: string) { this.frame(1, Buffer.from(text, "utf8")); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.s.destroy();
    this.onClose();
  }
}

// ---------------------------------------------------------------- the server

export async function dev(project: Project, o: { port: number }) {
  const ui = existsSync(join(project.root, "pocket.host.config.ts"));
  const out = join(project.root, "build", "dev");
  let js = "", pak: Buffer | null = null, slots: string | null = null, build = 0, error = "";
  const clients = new Set<Socket>();
  const broadcast = (m: object) => { const s = JSON.stringify(m); for (const c of clients) c.send(s); };

  // ---- the bundle
  let rebuild: () => Promise<void>;
  if (ui) {
    const { pocketCompile, pocketHost } = await import("./go.ts");
    rebuild = async () => {
      const b = pocketCompile(project.root, join(project.root, "pocket.host.config.ts"), pocketHost(), out, "app");
      js = readFileSync(b.js, "utf8");
      pak = readFileSync(b.pak);
      const s = join(project.root, "slots.json");
      slots = existsSync(s) ? readFileSync(s, "utf8") : null;
    };
  } else {
    const ctx = await esbuild.context({ ...appBuildOptions(project, join(out, "app.js"), { minify: false }), write: false });
    rebuild = async () => {
      const r = await ctx.rebuild();
      js = r.outputFiles?.[0]?.text ?? "";
    };
  }
  const run = async (why: string) => {
    const t0 = performance.now();
    try {
      await rebuild();
      error = "";
      build++;
      done(why === "start" ? "bundled" : `rebuilt ${dim(why)}`, `${kib(Buffer.byteLength(js))} in ${(performance.now() - t0).toFixed(0)} ms`);
      if (why !== "start") broadcast({ t: "reload", build });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      console.log(red(`✗ build failed\n${error}`));
      // the page shows the error until the next good build
      js = `globalThis.__threertShowError && __threertShowError(${JSON.stringify("Build failed\n\n" + error)});`;
      build++;
      broadcast({ t: "reload", build });
    }
  };
  await run("start");

  // ---- watch the project (sources, assets, config)
  let timer: NodeJS.Timeout | null = null;
  const pending = new Set<string>();
  const ignored = (f: string) => /(^|[/\\])(build|node_modules|\.git|\.pocket)([/\\]|$)/.test(f);
  watch(project.root, { recursive: true }, (_e, f) => {
    if (!f || ignored(f)) return;
    pending.add(f);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { const files = [...pending].join(", "); pending.clear(); void run(files); }, 60);
  });

  // ---- http
  const assets = project.assets ? join(project.root, project.assets) : null;
  const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" });
    res.end(body);
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (path === "/app.js") return send(res, 200, js, MIME[".js"]);
    if (path === "/app.pak") return pak ? send(res, 200, pak, "application/octet-stream") : send(res, 404, "", "text/plain");
    if (path === "/slots.json") return slots ? send(res, 200, slots, MIME[".json"]) : send(res, 404, "", "text/plain");
    if (path === "/__threert/manifest.json") return send(res, 200, JSON.stringify({ name: project.name, id: project.id, version: project.version, ui, build }), MIME[".json"]);
    if (path === "/" || path === "/index.html") return send(res, 200, `<!doctype html><title>${project.name}</title><p>Open this address in ThreeRT Go.</p>`, MIME[".html"]);
    if (assets) {
      const file = normalize(join(assets, path));
      if (file.startsWith(assets + sep) && existsSync(file) && statSync(file).isFile()) return send(res, 200, readFileSync(file), MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
    }
    send(res, 404, "not found", "text/plain");
  });
  server.on("upgrade", (req: IncomingMessage, sock: Duplex) => {
    if (!req.url?.startsWith("/__threert/ws")) { sock.destroy(); return; }
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const who = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    const c: Socket = new Socket(sock, (t) => message(who, t), () => clients.delete(c));
    clients.add(c);
  });
  const message = (who: string, text: string) => {
    let m: any;
    try { m = JSON.parse(text); } catch { return; }
    if (m.t === "hello") {
      const device = /iPhone|iPad/.test(m.ua) ? "iOS" : /Android/.test(m.ua) ? "Android" : "device";
      console.log(`${green("●")} ${device} connected ${dim(`${who} · ${Math.round(m.width)}×${Math.round(m.height)} @${m.dpr}x`)}`);
    } else if (m.t === "log") {
      const color = m.level === "error" ? red : m.level === "warn" ? yellow : (s: string) => s;
      console.log(`${dim(m.level.padEnd(5))} ${color(m.text)}`);
    } else if (m.t === "error") {
      console.log(red(`✗ ${m.text}${m.stack ? "\n" + dim(m.stack) : ""}`));
    }
  };
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(o.port, "0.0.0.0", () => resolve()); });

  // ---- advertise on the LAN (macOS has dns-sd built in)
  if (process.platform === "darwin") {
    const ad = spawn("dns-sd", ["-R", project.name, "_threert._tcp", "local", String(o.port), `id=${project.id}`], { stdio: "ignore" });
    process.on("exit", () => ad.kill());
  }

  // ---- the banner
  const ip = lanAddresses()[0] ?? "127.0.0.1";
  const url = `http://${ip}:${o.port}/`;
  const link = `threert://${ip}:${o.port}`;
  console.log(`\n${qr(link)}\n`);
  console.log(`  ${bold(project.name)} ${dim(ui ? "three.js + PocketJS" : "three.js")}`);
  console.log(`  ${cyan("›")} scan with the Camera app to open it in ThreeRT Go`);
  console.log(`  ${cyan("›")} or type ${bold(`${ip}:${o.port}`)} in ThreeRT Go`);
  console.log(`  ${dim(`${url}  ·  ${link}`)}\n`);
  console.log(`  ${magenta("r")} reload  ${magenta("i")} iOS simulator  ${magenta("a")} Android emulator  ${magenta("q")} quit\n`);

  // ---- keys
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", async (d: Buffer) => {
      const k = d.toString();
      if (k === "q" || k === "\u0003") process.exit(0);
      if (k === "r") { broadcast({ t: "reload", build }); step("reload sent", `${clients.size} device(s)`); }
      if (k === "i") await openInSimulator(link);
      if (k === "a") await openInEmulator(url, o.port);
    });
  }
  return { url, link, server };
}

/** ThreeRT Go on the booted simulator (installed first if needed), opened at the project. */
export async function openInSimulator(link: string) {
  const { bootedSimulator } = await import("./ios.ts");
  const udid = bootedSimulator(process.env.THREERT_SIM);
  const { GO_ID, installGo } = await import("./go.ts");
  if (spawnSync("xcrun", ["simctl", "get_app_container", udid, GO_ID], { stdio: "ignore" }).status !== 0) {
    step("installing ThreeRT Go on the simulator");
    process.env.THREERT_SIM = udid;
    await installGo("ios", { sim: true });
  }
  spawnSync("xcrun", ["simctl", "openurl", udid, link], { stdio: "inherit" });
  done("opened in the simulator", link);
}

export async function openInEmulator(url: string, port: number) {
  const { adb, GO_PACKAGE } = await import("./android.ts").catch(() => ({ adb: null as any, GO_PACKAGE: "" }));
  if (!adb) { warn("Android: not available in this build"); return; }
  // the emulator reaches the Mac at 10.0.2.2; a device on the LAN uses the address itself
  spawnSync(adb(), ["reverse", `tcp:${port}`, `tcp:${port}`], { stdio: "ignore" });
  spawnSync(adb(), ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", `threert://127.0.0.1:${port}`, GO_PACKAGE], { stdio: "inherit" });
  done("opened on Android", url);
}
