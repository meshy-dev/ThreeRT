// iOS: a .app per game, built by ios/build.ts (clang, no Xcode project), for
// the simulator by default. `--iphone` builds for a real device instead, signed
// with --identity and --profile (ios/README.md).
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { bundle, REPO } from "./bundle.ts";
import type { AppManifest } from "./manifest.ts";

export const label = "iOS Simulator";

export interface IosOptions { release?: boolean; iphone?: boolean; identity?: string; profile?: string; device?: string }

export function fileName(m: AppManifest, release: boolean) {
  return `${m.name.replace(/[^A-Za-z0-9]+/g, "") || "Game"}${release ? "" : "-dev"}.app`;
}

/** Bundles the game and builds its app. Returns the .app's path. */
export async function build(project: string, m: AppManifest, opts: IosOptions) {
  if (process.platform !== "darwin") throw new Error("iOS apps build on a Mac with Xcode.");
  const release = !!opts.release;
  const staged = await bundle(project, m, { release });
  const app = join(project, "build", opts.iphone ? "iphone" : "ios", fileName(m, release));
  execFileSync("node", [join(REPO, "ios/build.ts"), "--app", staged.out, "--out", app, "--build-dir", join(project, ".threert", "ios"),
    ...(release ? ["--release"] : []),
    ...(opts.iphone ? ["--device", ...(opts.identity ? ["--identity", opts.identity] : []), ...(opts.profile ? ["--profile", opts.profile] : [])] : [])],
  { stdio: "inherit" });
  return app;
}

interface SimDevice { udid: string; name: string; state: string; isAvailable: boolean }

function simulators(): { runtime: string; device: SimDevice }[] {
  let raw: string;
  try { raw = execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" }); }
  catch { throw new Error("xcrun simctl is missing. Install Xcode and run xcode-select -s /Applications/Xcode.app."); }
  const { devices } = JSON.parse(raw) as { devices: Record<string, SimDevice[]> };
  return Object.entries(devices).filter(([runtime]) => runtime.includes("SimRuntime.iOS"))
    .flatMap(([runtime, list]) => list.map(device => ({ runtime, device })));
}

/** The simulator to use: the one asked for, else a booted one, else the newest iPhone (booted now). */
export function device(wanted?: string): string {
  const all = simulators();
  if (!all.length) throw new Error("No iOS simulators. Add an iOS runtime in Xcode › Settings › Components.");
  let pick = wanted ? all.find(s => s.device.udid === wanted || s.device.name === wanted) : undefined;
  if (wanted && !pick) throw new Error(`No simulator ${wanted}. Available: ${all.map(s => s.device.name).join(", ")}`);
  pick ??= all.find(s => s.device.state === "Booted");
  pick ??= all.filter(s => s.device.name.startsWith("iPhone")).sort((a, b) => b.runtime.localeCompare(a.runtime, "en", { numeric: true }))[0] ?? all[0];
  if (pick.device.state !== "Booted") {
    console.log(`Booting ${pick.device.name}`);
    execFileSync("xcrun", ["simctl", "boot", pick.device.udid], { stdio: "inherit" });
    try { execFileSync("open", ["-a", "Simulator"]); } catch { /* headless is fine */ }
  }
  return pick.device.udid;
}

export function install(udid: string, app: string) {
  console.log(`Installing ${app}`);
  execFileSync("xcrun", ["simctl", "install", udid, app], { stdio: "inherit" });
}

export function installed(udid: string, m: AppManifest) {
  try { execFileSync("xcrun", ["simctl", "get_app_container", udid, m.id], { stdio: "ignore" }); return true; }
  catch { return false; }
}

/** The simulator shares the Mac's network, so the dev server is reachable as is. */
export function forward(_udid: string, port: number) {
  return `http://127.0.0.1:${port}`;
}

let console_: ChildProcess | undefined;

/** Starts the app from scratch. With a TTY its output (and the game's console) follows. */
export function launch(udid: string, m: AppManifest, dev?: string) {
  const args = ["simctl", "launch", "--terminate-running-process", ...(process.stdout.isTTY ? ["--console-pty"] : []), udid, m.id,
    ...(dev ? ["-threertDev", dev] : [])];
  if (!process.stdout.isTTY) return void execFileSync("xcrun", args, { stdio: "inherit" });
  console_?.kill();
  console_ = spawn("xcrun", args, { stdio: ["ignore", "inherit", "inherit"] });
}

/** Output arrives through launch; nothing to start separately. */
export function logs(_udid: string) { return undefined; }

export function stopLogs() { console_?.kill(); console_ = undefined; }

export function unforward(_udid: string, _port: number) { /* nothing was forwarded */ }

export async function run(project: string, m: AppManifest, opts: IosOptions) {
  if (opts.iphone) throw new Error("threert run ios starts the simulator app. For an iPhone, use threert build ios --iphone and install the .app with Xcode or devicectl.");
  const udid = device(opts.device);
  const app = await build(project, m, opts);
  install(udid, app);
  launch(udid, m);
  console.log(`Started ${m.name} in the simulator.`);
}
