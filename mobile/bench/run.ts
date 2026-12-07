// Measures packaged three.js apps on iOS (simulator or device) and Android (emulator or device):
// download and install size, cold first-frame time, frame interval, memory and CPU.
//
//   node run.ts [--apps out/apps.json] [--only <name,...>] [--platform ios-sim,android]
//               [--runs 10] [--full-runs 3] [--drop-caches] [--sim <udid|name>] [--serial <adb serial>]
//               [--device <devicectl id>] [--boot] [--label <text>]
//   node run.ts --report out/results/<file>.json        (re-print the markdown for a results file)
//
// Apps are described in a JSON array of descriptors (README.md, "App descriptors"); `node build.ts`
// writes out/apps.json for the WebView shells. Every app prints `[bench] <name> <ms> <json>` lines.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const ANDROID_HOME = process.env.ANDROID_HOME ?? "/opt/homebrew/share/android-commandlinetools";
const ADB = existsSync(join(ANDROID_HOME, "platform-tools/adb")) ? join(ANDROID_HOME, "platform-tools/adb") : "adb";
const DEFAULT_SIM = "ThreeRT Bench";
const PROTECTED_SERIALS = new Set(["cc4997ef"]); // AYN Thor: only with --allow-serial

// --- descriptors and results ------------------------------------------------------------------

type Platform = "ios-sim" | "ios-device" | "android";

/** One installable app. See README.md for the format. */
interface AppDescriptor {
  name: string;
  platform: Platform;
  shell: string;
  scene: string;
  id: string;
  app: string;
  download?: string;
  activity?: string;
  marks?: "stdout" | "oslog" | "logcat";
  notes?: string;
}

interface Mark {
  name: string;
  ms: number;
  extra: Record<string, unknown>;
}

interface ProcessSample {
  pid: number;
  name: string;
  bytes: number;
}

interface Run {
  kind: "first" | "cold";
  full: boolean;
  script?: number;
  firstFrame?: number;
  osLaunchMs?: number;
  frames?: Record<string, unknown>;
  firstFrameExtra?: Record<string, unknown>;
  memory?: { totalBytes: number; processes: ProcessSample[]; method: string };
  cpu?: { percent: number; windowMs: number; processes: { pid: number; name: string; cpuMs: number }[]; method: string };
  error?: string;
}

interface AppResult {
  descriptor: AppDescriptor;
  target: Record<string, unknown>;
  sizes: { downloadBytes: number | null; downloadNote: string; installBytes: number | null; installNote: string; installDetail?: Record<string, unknown>; dataAfterRunsBytes?: number | null };
  runs: Run[];
  summary?: Summary;
}

interface Stat {
  n: number;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

interface Summary {
  backend: string | null;
  canvas: string | null;
  firstLaunch: { script: number | null; firstFrame: number | null };
  cold: { script: Stat; firstFrame: Stat; osLaunchMs: Stat };
  frames: { avg: number | null; p95: number | null; jsAvg: number | null; jsP95: number | null };
  memoryBytes: number | null;
  cpuPercent: number | null;
  errors: number;
}

// --- small utilities ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sh(cmd: string, args: string[], opts: { input?: string; timeout?: number; allowFail?: boolean; cwd?: string } = {}): string {
  try {
    return execFileSync(cmd, args, {
      cwd: opts.cwd,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      input: opts.input,
      timeout: opts.timeout ?? 120_000,
      maxBuffer: 64 << 20,
    });
  } catch (e) {
    if (opts.allowFail) return "";
    const err = e as { stderr?: string; message: string };
    throw new Error(`${cmd} ${args.join(" ")}: ${err.stderr?.trim() || err.message}`);
  }
}

function treeBytes(path: string): number {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((n, f) => n + treeBytes(join(path, f)), 0);
}

function stat(values: (number | undefined | null)[]): Stat {
  const v = values.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  const q = (p: number) => (v.length ? v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)] : null);
  const median = v.length ? (v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2) : null;
  return { n: v.length, median, p90: q(0.9), min: v[0] ?? null, max: v[v.length - 1] ?? null };
}

function median(values: (number | undefined | null)[]): number | null {
  return stat(values).median;
}

const MARK_LINE = /\[bench\] (\S+) (-?\d+(?:\.\d+)?) (.*)$/;

/** Collects `[bench]` marks from a line stream and lets callers wait for them. */
class Marks {
  readonly seen = new Map<string, Mark>();
  private waiters: { name: string; resolve: (m: Mark) => void }[] = [];
  readonly lines: string[] = [];

  feed(raw: string): void {
    const line = raw.replace(/\r$/, "");
    this.lines.push(line);
    const m = MARK_LINE.exec(line);
    if (!m) return;
    let extra: Record<string, unknown> = {};
    try {
      extra = JSON.parse(m[3].trim() || "{}");
    } catch {
      extra = { raw: m[3] };
    }
    const mark = { name: m[1], ms: Number(m[2]), extra };
    if (this.seen.has(mark.name)) return; // one mark per name and launch
    this.seen.set(mark.name, mark);
    for (const w of this.waiters.filter((w) => w.name === mark.name)) w.resolve(mark);
    this.waiters = this.waiters.filter((w) => w.name !== mark.name);
  }

  wait(name: string, timeoutMs: number): Promise<Mark> {
    const have = this.seen.get(name);
    if (have) return Promise.resolve(have);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no "${name}" mark within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({ name, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
}

function readLines(child: ChildProcess, marks: Marks): void {
  for (const stream of [child.stdout, child.stderr]) {
    if (stream) createInterface({ input: stream }).on("line", (l) => marks.feed(l));
  }
}

// --- drivers -----------------------------------------------------------------------------------

interface Session {
  marks: Marks;
  osLaunchMs?: Promise<number | undefined>;
  stop(): void;
}

interface Driver {
  readonly platform: Platform;
  describe(): Record<string, unknown>;
  uninstall(app: AppDescriptor): void;
  install(app: AppDescriptor): void;
  installSize(app: AppDescriptor): { bytes: number | null; note: string; detail?: Record<string, unknown> };
  dataSize(app: AppDescriptor): number | null;
  terminate(app: AppDescriptor): Promise<void>;
  dropCaches(): boolean;
  launch(app: AppDescriptor): Session;
  /** The app's processes, including the WebView helpers it spawned after `before`. */
  processes(app: AppDescriptor, before: Set<number>): { pid: number; name: string }[];
  snapshot(): Set<number>;
  cpuMs(pids: number[]): Map<number, number>;
  memory(procs: { pid: number; name: string }[]): { totalBytes: number; processes: ProcessSample[]; method: string } | undefined;
  shutdown(): void;
}

/** ps-based CPU time (ms) of host processes; simulator processes are host processes. */
function hostCpuMs(pids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (!pids.length) return out;
  const text = sh("ps", ["-o", "pid=,time=", "-p", pids.join(",")], { allowFail: true });
  for (const line of text.trim().split("\n")) {
    const [pid, time] = line.trim().split(/\s+/);
    if (!pid || !time) continue;
    // [[dd-]hh:]mm:ss.cc
    const [days, rest] = time.includes("-") ? time.split("-") : ["0", time];
    const parts = rest.split(":").map(Number);
    let seconds = 0;
    for (const p of parts) seconds = seconds * 60 + p;
    out.set(Number(pid), (Number(days) * 86400 + seconds) * 1000);
  }
  return out;
}

class IosSimDriver implements Driver {
  readonly platform = "ios-sim" as const;
  readonly udid: string;
  private readonly bootedHere: boolean;
  private launchdPid = 0;

  constructor(nameOrUdid: string, boot: boolean) {
    const devices = JSON.parse(sh("xcrun", ["simctl", "list", "devices", "-j"])).devices as Record<string, { udid: string; name: string; state: string; isAvailable: boolean }[]>;
    const all = Object.entries(devices).flatMap(([runtime, list]) => list.map((d) => ({ ...d, runtime })));
    const dev = all.find((d) => d.udid === nameOrUdid) ?? all.find((d) => d.name === nameOrUdid && d.isAvailable);
    if (!dev) throw new Error(`no simulator "${nameOrUdid}"`);
    this.udid = dev.udid;
    this.bootedHere = dev.state !== "Booted";
    if (this.bootedHere) {
      if (!boot) throw new Error(`simulator ${dev.name} is not booted (pass --boot)`);
      sh("xcrun", ["simctl", "boot", this.udid]);
      sh("xcrun", ["simctl", "bootstatus", this.udid, "-b"], { timeout: 600_000 });
      settleAfterBoot();
    }
  }

  describe(): Record<string, unknown> {
    const devices = JSON.parse(sh("xcrun", ["simctl", "list", "devices", "-j"])).devices as Record<string, { udid: string; name: string; deviceTypeIdentifier: string }[]>;
    const [runtime, list] = Object.entries(devices).find(([, l]) => l.some((d) => d.udid === this.udid))!;
    const dev = list.find((d) => d.udid === this.udid)!;
    return {
      where: "iOS Simulator (not a real device)",
      device: dev.name,
      udid: this.udid,
      deviceType: dev.deviceTypeIdentifier.replace("com.apple.CoreSimulator.SimDeviceType.", ""),
      runtime: runtime.replace("com.apple.CoreSimulator.SimRuntime.", ""),
      host: hostInfo(),
    };
  }

  uninstall(app: AppDescriptor): void {
    sh("xcrun", ["simctl", "uninstall", this.udid, app.id], { allowFail: true });
  }

  install(app: AppDescriptor): void {
    sh("xcrun", ["simctl", "install", this.udid, app.app], { timeout: 300_000 });
  }

  private container(app: AppDescriptor, kind: "app" | "data"): string | null {
    return sh("xcrun", ["simctl", "get_app_container", this.udid, app.id, kind], { allowFail: true }).trim() || null;
  }

  installSize(app: AppDescriptor) {
    const path = this.container(app, "app");
    return path
      ? { bytes: treeBytes(path), note: "sum of file sizes of the installed .app in the simulator" }
      : { bytes: null, note: "app container not found" };
  }

  dataSize(app: AppDescriptor): number | null {
    const path = this.container(app, "data");
    return path ? treeBytes(path) : null;
  }

  async terminate(app: AppDescriptor): Promise<void> {
    sh("xcrun", ["simctl", "terminate", this.udid, app.id], { allowFail: true });
  }

  dropCaches(): boolean {
    return false; // needs root on the host (purge); not done
  }

  launch(app: AppDescriptor): Session {
    const marks = new Marks();
    if (app.marks === "oslog") {
      const log = spawn("xcrun", ["simctl", "spawn", this.udid, "log", "stream", "--style", "compact", "--predicate", 'eventMessage CONTAINS "[bench] "']);
      readLines(log, marks);
      const launch = spawn("xcrun", ["simctl", "launch", "--terminate-running-process", this.udid, app.id]);
      return { marks, stop: () => (log.kill(), launch.kill()) };
    }
    const child = spawn("xcrun", ["simctl", "launch", "--console-pty", "--terminate-running-process", this.udid, app.id]);
    readLines(child, marks);
    return { marks, stop: () => child.kill() };
  }

  private launchd(): number {
    if (this.launchdPid && hostCpuMs([this.launchdPid]).size) return this.launchdPid;
    const text = sh("ps", ["-ax", "-o", "pid=,command="]);
    const line = text.split("\n").find((l) => l.includes("launchd_sim") && l.includes(this.udid));
    this.launchdPid = line ? Number(line.trim().split(/\s+/)[0]) : 0;
    return this.launchdPid;
  }

  snapshot(): Set<number> {
    const text = sh("ps", ["-ax", "-o", "pid=,ppid="]);
    const launchd = this.launchd();
    return new Set(
      text.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter(([, ppid]) => ppid === launchd).map(([pid]) => pid),
    );
  }

  processes(app: AppDescriptor, before: Set<number>): { pid: number; name: string }[] {
    const appPath = this.container(app, "app");
    const launchd = this.launchd();
    const out: { pid: number; name: string }[] = [];
    for (const line of sh("ps", ["-ax", "-o", "pid=,ppid=,command="]).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m || Number(m[2]) !== launchd) continue;
      const pid = Number(m[1]);
      const command = m[3];
      if (appPath && command.startsWith(`${appPath}/`)) out.unshift({ pid, name: "app" });
      else if (!before.has(pid)) {
        const webkit = /com\.apple\.WebKit\.(WebContent|GPU|Networking)/.exec(command);
        if (webkit) out.push({ pid, name: `WebKit.${webkit[1]}` });
      }
    }
    return out;
  }

  cpuMs(pids: number[]): Map<number, number> {
    return hostCpuMs(pids);
  }

  memory(procs: { pid: number; name: string }[]) {
    if (!procs.length) return undefined;
    const dir = mkdtempSync(join(tmpdir(), "bench-fp-"));
    try {
      const file = join(dir, "fp.json");
      sh("footprint", ["--noCategories", "-j", file, ...procs.flatMap((p) => ["-p", String(p.pid)])], { allowFail: true, timeout: 60_000 });
      if (!existsSync(file)) return undefined;
      const data = JSON.parse(readFileSync(file, "utf8")) as { processes: { pid: number; footprint: number }[] };
      const processes = procs.map((p) => ({ ...p, bytes: data.processes.find((d) => d.pid === p.pid)?.footprint ?? 0 }));
      return { totalBytes: processes.reduce((n, p) => n + p.bytes, 0), processes, method: "footprint phys_footprint, summed over the app and its WebKit processes" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  shutdown(): void {
    if (this.bootedHere) sh("xcrun", ["simctl", "shutdown", this.udid], { allowFail: true });
  }
}

/** Physical iPhone through devicectl. Marks from the app's stdout (--console). Not verified: no device was available. */
class IosDeviceDriver implements Driver {
  readonly platform = "ios-device" as const;
  readonly device: string;

  constructor(device: string) {
    this.device = device;
  }

  describe(): Record<string, unknown> {
    return { where: "physical iOS device", device: this.device, host: hostInfo() };
  }

  uninstall(app: AppDescriptor): void {
    sh("xcrun", ["devicectl", "device", "uninstall", "app", "--device", this.device, app.id], { allowFail: true });
  }

  install(app: AppDescriptor): void {
    sh("xcrun", ["devicectl", "device", "install", "app", "--device", this.device, app.app], { timeout: 600_000 });
  }

  installSize() {
    return { bytes: null, note: "not measured on a device (use the .ipa size)" };
  }

  dataSize(): number | null {
    return null;
  }

  private pidOf(app: AppDescriptor): number | null {
    const dir = mkdtempSync(join(tmpdir(), "bench-dc-"));
    try {
      const file = join(dir, "p.json");
      sh("xcrun", ["devicectl", "device", "info", "processes", "--device", this.device, "--json-output", file], { allowFail: true });
      if (!existsSync(file)) return null;
      const procs = (JSON.parse(readFileSync(file, "utf8")).result?.runningProcesses ?? []) as { processIdentifier: number; executable?: string }[];
      const name = app.app.split("/").pop()!;
      return procs.find((p) => p.executable?.includes(`/${name}/`))?.processIdentifier ?? null;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async terminate(app: AppDescriptor): Promise<void> {
    const pid = this.pidOf(app);
    if (pid) sh("xcrun", ["devicectl", "device", "process", "signal", "--device", this.device, "--pid", String(pid), "--signal", "SIGKILL"], { allowFail: true });
  }

  dropCaches(): boolean {
    return false;
  }

  launch(app: AppDescriptor): Session {
    const marks = new Marks();
    const child = spawn("xcrun", ["devicectl", "device", "process", "launch", "--device", this.device, "--terminate-existing", "--console", app.id]);
    readLines(child, marks);
    return { marks, stop: () => child.kill() };
  }

  snapshot(): Set<number> {
    return new Set();
  }

  processes(): { pid: number; name: string }[] {
    return []; // memory and CPU are not sampled on a device
  }

  cpuMs(): Map<number, number> {
    return new Map();
  }

  memory() {
    return undefined;
  }

  shutdown(): void {}
}

class AndroidDriver implements Driver {
  readonly platform = "android" as const;
  private emulator: ChildProcess | null = null;
  private readonly hasSu: boolean;
  readonly serial: string;

  constructor(serial: string, boot: { avd?: string; avdHome?: string } | null) {
    this.serial = serial;
    const online = () => sh(ADB, ["devices"]).split("\n").some((l) => l.startsWith(`${serial}\t`) && l.endsWith("device"));
    if (!online()) {
      const port = /^emulator-(\d+)$/.exec(serial)?.[1];
      if (!boot?.avd || !port) throw new Error(`adb device ${serial} is not online (pass --boot with an emulator serial)`);
      this.emulator = spawn(join(ANDROID_HOME, "emulator/emulator"), ["-avd", boot.avd, "-port", port, "-no-window", "-gpu", "host", "-no-audio", "-no-boot-anim", "-no-snapshot-save"], {
        env: { ...process.env, ANDROID_AVD_HOME: boot.avdHome ?? join(ROOT, "out/avd") },
        stdio: "ignore",
        detached: false,
      });
      sh(ADB, ["-s", serial, "wait-for-device"], { timeout: 300_000 });
      for (let i = 0; i < 300 && this.adb(["shell", "getprop", "sys.boot_completed"], true).trim() !== "1"; i++) execFileSync("sleep", ["1"]);
      settleAfterBoot();
    }
    this.hasSu = this.adb(["shell", "su 0 id -u"], true).trim() === "0";
  }

  adb(args: string[], allowFail = false): string {
    return sh(ADB, ["-s", this.serial, ...args], { allowFail, timeout: 300_000 });
  }

  private root(cmd: string): string {
    return this.hasSu ? this.adb(["shell", `su 0 sh -c '${cmd}'`], true) : this.adb(["shell", cmd], true);
  }

  describe(): Record<string, unknown> {
    const prop = (p: string) => this.adb(["shell", "getprop", p], true).trim();
    const emulator = prop("ro.kernel.qemu") === "1" || prop("ro.boot.qemu") === "1" || this.serial.startsWith("emulator-");
    const provider = /Current WebView package \(name, version\): \(([^,]+), ([^)]+)\)/.exec(this.adb(["shell", "dumpsys", "webviewupdate"], true));
    return {
      where: emulator ? "Android Emulator (not a real device)" : "physical Android device",
      serial: this.serial,
      model: prop("ro.product.model"),
      android: prop("ro.build.version.release"),
      sdk: prop("ro.build.version.sdk"),
      abi: prop("ro.product.cpu.abi"),
      webview: provider ? `${provider[1]} ${provider[2]}` : null,
      gpu: emulator ? prop("ro.hardware.egl") || prop("ro.boot.hardware.egl") : prop("ro.hardware.egl"),
      host: emulator ? hostInfo() : undefined,
    };
  }

  uninstall(app: AppDescriptor): void {
    this.adb(["uninstall", app.id], true);
  }

  install(app: AppDescriptor): void {
    this.adb(["install", "-r", app.app]);
  }

  installSize(app: AppDescriptor) {
    const apk = this.adb(["shell", "pm", "path", app.id], true).trim().split("\n")[0]?.replace(/^package:/, "");
    if (!apk) return { bytes: null, note: "package not installed" };
    const dir = apk.slice(0, apk.lastIndexOf("/"));
    const du = /^(\d+)/.exec(this.root(`du -sk ${dir}`).trim());
    const files = this.root(`ls -lR ${dir}`);
    const detail: Record<string, unknown> = { dir, listing: files.trim().split("\n").filter((l) => /\.(apk|odex|vdex|art|dm)$/.test(l)).map((l) => l.trim().split(/\s+/).slice(4).join(" ")) };
    const diskstats = this.adb(["shell", "dumpsys", "diskstats"], true);
    const names = /Package Names: (\[.*\])/.exec(diskstats);
    const sizes = /App Sizes: (\[.*\])/.exec(diskstats);
    if (names && sizes) {
      const i = (JSON.parse(names[1]) as string[]).indexOf(app.id);
      if (i >= 0) detail.diskstatsAppSize = (JSON.parse(sizes[1]) as number[])[i];
    }
    return du
      ? { bytes: Number(du[1]) * 1024, note: "du -sk of the install dir (base.apk + oat/)", detail }
      : { bytes: null, note: "du of the install dir failed (needs root)", detail };
  }

  dataSize(app: AppDescriptor): number | null {
    const du = /^(\d+)/.exec(this.root(`du -sk /data/user/0/${app.id}`).trim());
    return du ? Number(du[1]) * 1024 : null;
  }

  async terminate(app: AppDescriptor): Promise<void> {
    this.adb(["shell", "am", "force-stop", app.id], true);
  }

  dropCaches(): boolean {
    if (!this.hasSu) return false;
    this.root("sync; echo 3 > /proc/sys/vm/drop_caches");
    return true;
  }

  launch(app: AppDescriptor): Session {
    const marks = new Marks();
    this.adb(["logcat", "-c"], true);
    const log = spawn(ADB, ["-s", this.serial, "logcat", "-v", "raw", "-s", "bench:I"]);
    readLines(log, marks);
    const activity = app.activity ?? this.adb(["shell", "cmd", "package", "resolve-activity", "--brief", app.id]).trim().split("\n").pop()!;
    const component = activity.includes("/") ? activity : `${app.id}/${activity}`;
    const osLaunchMs = new Promise<number | undefined>((resolve) => {
      const am = spawn(ADB, ["-s", this.serial, "shell", "am", "start", "-W", "-n", component]);
      let text = "";
      am.stdout.on("data", (d) => (text += d));
      am.on("close", () => resolve(Number(/TotalTime: (\d+)/.exec(text)?.[1]) || undefined));
    });
    return { marks, osLaunchMs, stop: () => log.kill() };
  }

  snapshot(): Set<number> {
    return new Set();
  }

  processes(app: AppDescriptor): { pid: number; name: string }[] {
    const pid = Number(this.adb(["shell", "pidof", app.id], true).trim().split(/\s+/)[0]);
    if (!pid) return [];
    const out = [{ pid, name: "app" }];
    const uid = Number(this.adb(["shell", "stat", "-c", "%u", `/proc/${pid}`], true).trim());
    const appId = uid % 100000 - 10000;
    // Isolated WebView renderers carry their host app's uid: ProcessRecord{... <pid>:<name>/u0a<appId>i<n>}
    const records = this.adb(["shell", "dumpsys", "activity", "processes"], true);
    const re = new RegExp(`ProcessRecord\\{\\w+ (\\d+):([^/}]+)/u0a${appId}i\\d+\\}`, "g");
    const seen = new Set<number>();
    for (const m of records.matchAll(re)) {
      const p = Number(m[1]);
      if (seen.has(p)) continue;
      seen.add(p);
      out.push({ pid: p, name: m[2].includes("sandboxed_process") ? "webview-renderer" : m[2] });
    }
    return out;
  }

  cpuMs(pids: number[]): Map<number, number> {
    const out = new Map<number, number>();
    if (!pids.length) return out;
    const text = this.adb(["shell", `for p in ${pids.join(" ")}; do echo "$p $(cat /proc/$p/stat 2>/dev/null)"; done`], true);
    for (const line of text.trim().split("\n")) {
      const pid = Number(line.split(" ")[0]);
      const after = line.slice(line.lastIndexOf(")") + 2).split(" ");
      // fields after "(comm)": state(3) ... utime(14) stime(15) in clock ticks (USER_HZ = 100)
      const ticks = Number(after[11]) + Number(after[12]);
      if (pid && Number.isFinite(ticks)) out.set(pid, ticks * 10);
    }
    return out;
  }

  memory(procs: { pid: number; name: string }[]) {
    const processes = procs.map((p) => {
      const text = this.adb(["shell", "dumpsys", "meminfo", String(p.pid)], true);
      const pss = /TOTAL PSS:\s+(\d+)/.exec(text) ?? /^\s*TOTAL\s+(\d+)/m.exec(text);
      return { ...p, bytes: pss ? Number(pss[1]) * 1024 : 0 };
    });
    return { totalBytes: processes.reduce((n, p) => n + p.bytes, 0), processes, method: "dumpsys meminfo TOTAL PSS, summed over the app and its WebView renderer" };
  }

  shutdown(): void {
    if (this.emulator) {
      this.adb(["emu", "kill"], true);
      this.emulator = null;
    }
  }
}

/** A freshly booted OS keeps working for a while (indexing, dexopt, app updates); launches made then are slow. */
function settleAfterBoot(): void {
  const seconds = Number(arg("--boot-settle") ?? 60);
  console.log(`booted; waiting ${seconds} s for the OS to settle`);
  execFileSync("sleep", [String(seconds)]);
}

function hostInfo(): Record<string, string> {
  return {
    cpu: sh("sysctl", ["-n", "machdep.cpu.brand_string"], { allowFail: true }).trim(),
    model: sh("sysctl", ["-n", "hw.model"], { allowFail: true }).trim(),
    macos: sh("sw_vers", ["-productVersion"], { allowFail: true }).trim(),
    // Other work on the Mac competes with simulators and emulators; keep the load next to the numbers.
    loadavg: sh("sysctl", ["-n", "vm.loadavg"], { allowFail: true }).trim().replace(/[{}]/g, "").trim(),
    ncpu: sh("sysctl", ["-n", "hw.ncpu"], { allowFail: true }).trim(),
  };
}

// --- measuring ---------------------------------------------------------------------------------

interface Options {
  runs: number;
  fullRuns: number;
  dropCaches: boolean;
  markTimeoutMs: number;
  settleMs: number;
}

async function launchOnce(driver: Driver, app: AppDescriptor, kind: Run["kind"], full: boolean, opts: Options): Promise<Run> {
  await driver.terminate(app);
  await sleep(opts.settleMs);
  if (opts.dropCaches) driver.dropCaches();
  const before = driver.snapshot();
  const session = driver.launch(app);
  const run: Run = { kind, full };
  try {
    run.script = (await session.marks.wait("script", opts.markTimeoutMs)).ms;
    const first = await session.marks.wait("first-frame", opts.markTimeoutMs);
    run.firstFrame = first.ms;
    run.firstFrameExtra = first.extra;
    if (full) {
      const procs = driver.processes(app, before);
      const t0 = performance.now();
      const cpu0 = driver.cpuMs(procs.map((p) => p.pid));
      run.frames = (await session.marks.wait("frames", opts.markTimeoutMs)).extra;
      const cpu1 = driver.cpuMs(procs.map((p) => p.pid));
      const windowMs = performance.now() - t0;
      if (cpu0.size && cpu1.size) {
        const per = procs.filter((p) => cpu0.has(p.pid) && cpu1.has(p.pid)).map((p) => ({ ...p, cpuMs: cpu1.get(p.pid)! - cpu0.get(p.pid)! }));
        const total = per.reduce((n, p) => n + p.cpuMs, 0);
        run.cpu = { percent: Math.round((total / windowMs) * 1000) / 10, windowMs: Math.round(windowMs), processes: per, method: driver.platform === "android" ? "/proc/<pid>/stat utime+stime" : "ps cputime" };
      }
      // Processes can appear after first-frame (rare); measure memory over a fresh list.
      run.memory = driver.memory(driver.processes(app, before));
    }
    run.osLaunchMs = await Promise.race([session.osLaunchMs ?? Promise.resolve(undefined), sleep(5000).then(() => undefined)]);
  } catch (e) {
    run.error = (e as Error).message;
    const tail = session.marks.lines.slice(-5).join(" | ");
    if (tail) run.error += ` (last output: ${tail.slice(0, 300)})`;
  } finally {
    session.stop();
    await driver.terminate(app);
  }
  return run;
}

function summarize(r: AppResult): Summary {
  const ok = r.runs.filter((x) => !x.error);
  const cold = ok.filter((x) => x.kind === "cold");
  const first = ok.find((x) => x.kind === "first");
  const full = ok.filter((x) => x.full && x.frames);
  const ffExtra = ok.find((x) => x.firstFrameExtra)?.firstFrameExtra ?? {};
  const fv = (k: string) => median(full.map((x) => x.frames?.[k] as number | undefined));
  return {
    backend: (ffExtra.backend as string) ?? null,
    canvas: ffExtra.width ? `${ffExtra.width}x${ffExtra.height}` : null,
    firstLaunch: { script: first?.script ?? null, firstFrame: first?.firstFrame ?? null },
    cold: { script: stat(cold.map((x) => x.script)), firstFrame: stat(cold.map((x) => x.firstFrame)), osLaunchMs: stat(cold.map((x) => x.osLaunchMs)) },
    frames: { avg: fv("avg"), p95: fv("p95"), jsAvg: fv("jsAvg"), jsP95: fv("jsP95") },
    memoryBytes: median(full.map((x) => x.memory?.totalBytes)),
    cpuPercent: median(full.map((x) => x.cpu?.percent)),
    errors: r.runs.length - ok.length,
  };
}

function downloadSize(app: AppDescriptor): { bytes: number | null; note: string } {
  if (app.platform === "android") return { bytes: statSync(app.app).size, note: ".apk as built" };
  if (app.download && existsSync(app.download)) return { bytes: statSync(app.download).size, note: ".ipa (zipped Payload/)" };
  // No .ipa given: zip the .app the way an .ipa is laid out.
  const dir = mkdtempSync(join(tmpdir(), "bench-ipa-"));
  try {
    mkdirSync(join(dir, "Payload"));
    sh("ditto", [app.app, join(dir, "Payload", app.app.split("/").pop()!)]);
    sh("zip", ["-qry", "-X", "app.ipa", "Payload"], { cwd: dir });
    return { bytes: statSync(join(dir, "app.ipa")).size, note: ".ipa (zipped Payload/, made by run.ts)" };
  } catch {
    return { bytes: null, note: "could not zip" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- report ------------------------------------------------------------------------------------

const mb = (b: number | null | undefined) => (b == null ? "–" : (b / 1e6).toFixed(b < 10e6 ? 2 : 1));
const ms = (v: number | null | undefined) => (v == null ? "–" : Math.round(v).toString());
const num = (v: number | null | undefined, d = 1) => (v == null ? "–" : v.toFixed(d));

function markdown(results: { startedAt: string; label?: string; options: Options; apps: AppResult[] }): string {
  const out: string[] = [];
  out.push(`# three.js mobile bench, ${results.startedAt}${results.label ? ` (${results.label})` : ""}`, "");
  out.push(`${results.options.runs} cold launches per app after one first launch; frames, memory and CPU are medians over the first ${results.options.fullRuns} cold launches plus the first launch.`);
  out.push(`Caches dropped before each launch: ${results.options.dropCaches ? "yes (Android, su)" : "no"}. Times are ms since process start. Sizes in MB (10^6 bytes).`, "");
  const groups = new Map<string, AppResult[]>();
  for (const r of results.apps) {
    const key = JSON.stringify([r.descriptor.platform, r.target.where, r.target.device ?? r.target.model, r.target.runtime ?? r.target.android]);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const list of groups.values()) {
    const t = list[0].target;
    out.push(`## ${t.where}: ${[t.device ?? t.model, t.runtime ?? (t.android ? `Android ${t.android}` : ""), t.webview ? `WebView ${t.webview}` : ""].filter(Boolean).join(", ")}`);
    const host = t.host as Record<string, string> | undefined;
    if (host) out.push(`Host: ${host.cpu}, ${host.ncpu} CPUs, macOS ${host.macos}; load average when this target started: ${host.loadavg}${t.loadavgEnd ? `, when it ended: ${t.loadavgEnd}` : ""}.`);
    out.push("");
    out.push("| app | shell | scene | backend | canvas | download | install | first launch: first frame | cold first frame: median | p90 | min | script (median) | frame avg / p95 | JS per frame avg / p95 | memory | CPU | errors |");
    out.push("|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const r of list) {
      const s = r.summary!;
      out.push(
        `| ${r.descriptor.name} | ${r.descriptor.shell} | ${r.descriptor.scene} | ${s.backend ?? "–"} | ${s.canvas ?? "–"} | ${mb(r.sizes.downloadBytes)} | ${mb(r.sizes.installBytes)} | ${ms(s.firstLaunch.firstFrame)} | ${ms(s.cold.firstFrame.median)} | ${ms(s.cold.firstFrame.p90)} | ${ms(s.cold.firstFrame.min)} | ${ms(s.cold.script.median)} | ${num(s.frames.avg, 2)} / ${num(s.frames.p95, 2)} | ${num(s.frames.jsAvg, 2)} / ${num(s.frames.jsP95, 2)} | ${mb(s.memoryBytes)} | ${s.cpuPercent == null ? "–" : `${num(s.cpuPercent)} %`} | ${s.errors} |`,
      );
    }
    const os = list.filter((r) => r.summary?.cold.osLaunchMs.median != null);
    if (os.length) out.push("", `Android \`am start -W\` TotalTime (launch to first Android frame), median: ${os.map((r) => `${r.descriptor.name} ${ms(r.summary!.cold.osLaunchMs.median)}`).join(", ")}.`);
    out.push("");
  }
  out.push("Memory: iOS simulator = phys_footprint (footprint) of the app + its WebKit WebContent/GPU/Networking processes; Android = dumpsys meminfo TOTAL PSS of the app + its WebView renderer. GPU memory of a simulator/emulator lives in host processes and is not included.");
  out.push("CPU: percent of one core over the 300 measured frames, summed over the same processes. Simulator/emulator GPU work runs in host processes and is not included.");
  return `${out.join("\n")}\n`;
}

// --- main --------------------------------------------------------------------------------------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

async function main(): Promise<void> {
  const report = arg("--report");
  if (report) {
    process.stdout.write(markdown(JSON.parse(readFileSync(report, "utf8"))));
    return;
  }
  const appsFile = resolve(arg("--apps") ?? join(ROOT, "out/apps.json"));
  const base = dirname(appsFile);
  const relativeTo = base.endsWith("/out") ? dirname(base) : base; // build.ts writes paths relative to mobile/bench
  let apps = (JSON.parse(readFileSync(appsFile, "utf8")) as AppDescriptor[]).map((a) => ({
    ...a,
    app: isAbsolute(a.app) ? a.app : resolve(relativeTo, a.app),
    download: a.download ? (isAbsolute(a.download) ? a.download : resolve(relativeTo, a.download)) : undefined,
  }));
  const only = arg("--only")?.split(",");
  if (only) apps = apps.filter((a) => only.includes(a.name));
  const platforms = arg("--platform")?.split(",");
  if (platforms) apps = apps.filter((a) => platforms.includes(a.platform));
  const opts: Options = {
    runs: Number(arg("--runs") ?? 10),
    fullRuns: Number(arg("--full-runs") ?? 3),
    dropCaches: flag("--drop-caches"),
    markTimeoutMs: Number(arg("--timeout") ?? 60_000),
    settleMs: Number(arg("--settle") ?? 1500),
  };
  const boot = flag("--boot");
  const startedAt = new Date().toISOString();
  const results = { startedAt, label: arg("--label"), options: opts, apps: [] as AppResult[] };
  const outDir = join(ROOT, "out/results");
  mkdirSync(outDir, { recursive: true });
  const stamp = startedAt.replace(/[:.]/g, "-").slice(0, 19);
  const save = () => {
    writeFileSync(join(outDir, `${stamp}.json`), `${JSON.stringify(results, null, 2)}\n`);
    writeFileSync(join(outDir, `${stamp}.md`), markdown(results));
  };

  for (const platform of ["ios-sim", "ios-device", "android"] as Platform[]) {
    const list = apps.filter((a) => a.platform === platform);
    if (!list.length) continue;
    let driver: Driver;
    try {
      if (platform === "ios-sim") driver = new IosSimDriver(arg("--sim") ?? DEFAULT_SIM, boot);
      else if (platform === "ios-device") {
        const device = arg("--device");
        if (!device) throw new Error("ios-device apps need --device <devicectl identifier>");
        driver = new IosDeviceDriver(device);
      } else {
        const serial = arg("--serial") ?? "emulator-5580";
        if (PROTECTED_SERIALS.has(serial) && arg("--allow-serial") !== serial) throw new Error(`refusing to install on ${serial} without --allow-serial ${serial}`);
        driver = new AndroidDriver(serial, boot ? { avd: arg("--avd") ?? "bench35", avdHome: arg("--avd-home") } : null);
      }
    } catch (e) {
      console.error(`skipping ${platform}: ${(e as Error).message}`);
      continue;
    }
    const target = driver.describe();
    console.log(`\n== ${platform}: ${JSON.stringify(target)}`);
    const entries = list.map((descriptor) => ({ descriptor, target, sizes: {} as AppResult["sizes"], runs: [] as Run[] }) satisfies AppResult);
    results.apps.push(...entries);
    try {
      // Install everything first, then interleave the apps run by run so drift hits all of them alike.
      for (const r of entries) {
        const a = r.descriptor;
        console.log(`install ${a.name}`);
        await driver.terminate(a);
        driver.uninstall(a);
        driver.install(a);
        const dl = downloadSize(a);
        const inst = driver.installSize(a);
        r.sizes = { downloadBytes: dl.bytes, downloadNote: dl.note, installBytes: inst.bytes, installNote: inst.note, installDetail: inst.detail };
      }
      for (let round = 0; round <= opts.runs; round++) {
        for (const r of entries) {
          const kind = round === 0 ? "first" : "cold";
          const full = round <= opts.fullRuns;
          const run = await launchOnce(driver, r.descriptor, kind, full, opts);
          r.runs.push(run);
          console.log(
            `${r.descriptor.name} ${kind}${round ? ` #${round}` : ""}: ${run.error ? `ERROR ${run.error}` : `script ${ms(run.script)} first-frame ${ms(run.firstFrame)}${run.frames ? ` frames ${JSON.stringify(run.frames)}` : ""}${run.memory ? ` mem ${mb(run.memory.totalBytes)} MB` : ""}${run.cpu ? ` cpu ${run.cpu.percent} %` : ""}`}`,
          );
        }
        for (const r of entries) r.summary = summarize(r);
        save();
      }
      for (const r of entries) r.sizes.dataAfterRunsBytes = driver.dataSize(r.descriptor);
      target.loadavgEnd = sh("sysctl", ["-n", "vm.loadavg"], { allowFail: true }).trim().replace(/[{}]/g, "").trim();
    } finally {
      driver.shutdown();
    }
    for (const r of entries) r.summary = summarize(r);
    save();
  }
  save();
  console.log(`\n${markdown(results)}`);
  console.log(`results: ${join(outDir, `${stamp}.json`)}`);
}

await main();
