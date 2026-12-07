// iOS: the app bundle (the shared shell executable + Info.plist + the app's files), signed, and
// installed on a simulator or a device.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bundleApp, dirSize, variantFor } from "./bundle.ts";
import { bold, dim, done, fail, kib, step, warn } from "./log.ts";
import type { Project } from "./project.ts";
import { iosShell, runtimeJs } from "./shell.ts";
import { cli } from "./paths.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function plistValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "<true/>" : "<false/>";
  if (typeof v === "number") return Number.isInteger(v) ? `<integer>${v}</integer>` : `<real>${v}</real>`;
  if (Array.isArray(v)) return `<array>${v.map(plistValue).join("")}</array>`;
  if (v && typeof v === "object") return `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${plistValue(x)}`).join("")}</dict>`;
  return `<string>${esc(String(v))}</string>`;
}
const plist = (d: Record<string, unknown>) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${plistValue(d)}</plist>
`;

export interface IosBuild {
  app: string;
  bundleId: string;
}

export interface IosOptions {
  sim: boolean;
  release: boolean;
  /** extra Info.plist keys (the dev client's) */
  plist?: Record<string, unknown>;
  /** device build signed ad hoc (not installable: for measuring) */
  adhoc?: boolean;
  /** skip bundling the app (the dev client ships its own) */
  appDir?: string;
  name?: string;
  bundleId?: string;
}

export async function buildIos(project: Project, o: IosOptions): Promise<IosBuild> {
  const target = o.sim ? "ios-sim" : "ios";
  const shell = iosShell(target, variantFor(project, o.appDir));
  const runtime = await runtimeJs();
  const name = o.name ?? project.name;
  const bundleId = o.bundleId ?? project.ios.bundleId;
  const out = join(project.root, "build", target);
  const app = join(out, `${name.replace(/[^\w.-]+/g, "")}.app`);
  rmSync(app, { recursive: true, force: true });
  mkdirSync(app, { recursive: true });
  if (o.appDir) execFileSync("cp", ["-R", o.appDir, join(app, "app")]);
  else {
    step("bundling", project.entry);
    const b = await bundleApp(project, join(app, "app"), { minify: o.release, sourcemap: false });
    done("app.js", `${kib(b.bytes)} in ${b.ms.toFixed(0)} ms`);
  }
  copyFileSync(shell, join(app, "ThreeRT"));
  copyFileSync(runtime, join(app, "runtime.js"));
  const orient = { portrait: ["UIInterfaceOrientationPortrait"], landscape: ["UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"], any: ["UIInterfaceOrientationPortrait", "UIInterfaceOrientationLandscapeLeft", "UIInterfaceOrientationLandscapeRight"] }[project.orientation];
  writeFileSync(join(app, "Info.plist"), plist({
    CFBundleDevelopmentRegion: "en",
    CFBundleExecutable: "ThreeRT",
    CFBundleIdentifier: bundleId,
    CFBundleInfoDictionaryVersion: "6.0",
    CFBundleName: name.slice(0, 15),
    CFBundleDisplayName: name,
    CFBundlePackageType: "APPL",
    CFBundleShortVersionString: project.version,
    CFBundleVersion: String(project.build),
    CFBundleSupportedPlatforms: [o.sim ? "iPhoneSimulator" : "iPhoneOS"],
    DTPlatformName: o.sim ? "iphonesimulator" : "iphoneos",
    MinimumOSVersion: project.ios.minimumOS,
    LSRequiresIPhoneOS: true,
    UIDeviceFamily: [1, 2],
    UIRequiredDeviceCapabilities: ["arm64", "metal"],
    UILaunchScreen: {},
    UIUserInterfaceStyle: "Dark",
    UIStatusBarHidden: true,
    UIRequiresFullScreen: true,
    UISupportedInterfaceOrientations: orient,
    "UISupportedInterfaceOrientations~ipad": orient,
    CADisableMinimumFrameDurationOnPhone: true,
    UIApplicationSceneManifest: {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: { UIWindowSceneSessionRoleApplication: [{ UISceneConfigurationName: "Default", UISceneDelegateClassName: "ThreeScene" }] },
    },
    ThreeRTFPS: project.fps,
    ...(o.plist ?? {}),
  }));
  writeFileSync(join(app, "PkgInfo"), "APPL????");
  icons(project, app, o.sim);
  sign(app, o.sim || !!o.adhoc, project);
  done(`${bold(name)}.app`, `${kib(dirSize(app))} ${dim(app)}`);
  if (!o.sim && o.release && !o.adhoc) {
    // the .ipa: what Transporter / `xcrun altool` uploads, or Apple Configurator installs
    const ipa = join(out, `${name.replace(/[^\w.-]+/g, "")}.ipa`);
    const tmp = join(out, "ipa");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(join(tmp, "Payload"), { recursive: true });
    execFileSync("cp", ["-R", app, join(tmp, "Payload")]);
    rmSync(ipa, { force: true });
    execFileSync("zip", ["-q", "-r", "-y", ipa, "Payload"], { cwd: tmp });
    rmSync(tmp, { recursive: true, force: true });
    done(`${bold(name)}.ipa`, `${kib(statSync(ipa).size)} ${dim(ipa)}`);
  }
  return { app, bundleId };
}

/** the app icon: the project's 1024 px PNG (threert.json "icon"), compiled into the asset catalog */
function icons(project: Project, app: string, sim: boolean) {
  const src = project.icon ? join(project.root, project.icon) : join(cli, "assets", "icon.png");
  if (!existsSync(src)) { warn(`icon ${src} not found`); return; }
  const work = join(app, "..", "xcassets");
  const set = join(work, "Assets.xcassets", "AppIcon.appiconset");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(set, { recursive: true });
  copyFileSync(src, join(set, "icon.png"));
  writeFileSync(join(work, "Assets.xcassets", "Contents.json"), JSON.stringify({ info: { author: "threert", version: 1 } }));
  writeFileSync(join(set, "Contents.json"), JSON.stringify({ images: [{ filename: "icon.png", idiom: "universal", platform: "ios", size: "1024x1024" }], info: { author: "threert", version: 1 } }));
  const partial = join(work, "partial.plist");
  const r = spawnSync("xcrun", ["actool", join(work, "Assets.xcassets"), "--compile", app, "--platform", sim ? "iphonesimulator" : "iphoneos", "--minimum-deployment-target", project.ios.minimumOS, "--app-icon", "AppIcon", "--output-partial-info-plist", partial, "--target-device", "iphone", "--target-device", "ipad", "--output-format", "human-readable-text"], { encoding: "utf8" });
  if (r.status !== 0) { warn(`actool: ${r.stderr || r.stdout}`); return; }
  // the catalog's keys (CFBundleIcons…) into Info.plist
  const info = join(app, "Info.plist");
  const merged = { ...JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", info], { encoding: "utf8" })), ...JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", partial], { encoding: "utf8" })) };
  writeFileSync(info, plist(merged));
  rmSync(work, { recursive: true, force: true });
}

function sign(app: string, sim: boolean, project: Project) {
  if (sim) {
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", app], { stdio: "ignore" });
    return;
  }
  // a device: an Apple Development identity and a provisioning profile for the bundle id
  const team = process.env.THREERT_TEAM ?? project.ios.team;
  const profile = findProfile(project.ios.bundleId, team);
  if (!profile) fail(`no provisioning profile for ${project.ios.bundleId}${team ? ` (team ${team})` : ""}: open Xcode once with this bundle id, or set ios.bundleId to one you have`);
  copyFileSync(profile.path, join(app, "embedded.mobileprovision"));
  const ent = join(app, "..", "entitlements.plist");
  writeFileSync(ent, plist(profile.entitlements));
  // the identity whose certificate the profile lists (a keychain often has several "Apple Development")
  const identity = process.env.THREERT_IDENTITY ?? profile.identity ?? "Apple Development";
  execFileSync("codesign", ["--force", "--sign", identity, "--entitlements", ent, "--timestamp=none", app], { stdio: "inherit" });
}

/** SHA-1s of the code-signing identities in the keychain */
function identities(): Set<string> {
  try {
    const out = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
    return new Set([...out.matchAll(/\b([0-9A-F]{40})\b/g)].map((m) => m[1]));
  } catch {
    return new Set();
  }
}

function findProfile(bundleId: string, team?: string): { path: string; entitlements: Record<string, unknown>; identity?: string } | null {
  const have = identities();
  const dirs = [join(process.env.HOME ?? "", "Library/MobileDevice/Provisioning Profiles"), join(process.env.HOME ?? "", "Library/Developer/Xcode/UserData/Provisioning Profiles")];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      if (!f.endsWith(".mobileprovision")) continue;
      const path = join(d, f);
      let xml: string;
      try { xml = execFileSync("security", ["cms", "-D", "-i", path], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { continue; }
      // (a profile holds <data> and <date> values that plutil cannot turn into JSON: key by key)
      const tmp = join(tmpdir(), `threert-profile-${process.pid}.plist`);
      writeFileSync(tmp, xml);
      const get = (key: string, fmt: "raw" | "json" = "raw") => {
        try { return execFileSync("plutil", ["-extract", key, fmt, "-o", "-", tmp], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
      };
      const ent = JSON.parse(get("Entitlements", "json") || "{}");
      const appId: string = ent["application-identifier"] ?? "";
      const t = get("TeamIdentifier.0");
      const expires = get("ExpirationDate");
      const certs: string[] = [];
      for (let i = 0; ; i++) {
        const b64 = get(`DeveloperCertificates.${i}`);
        if (!b64) break;
        certs.push(createHash("sha1").update(Buffer.from(b64, "base64")).digest("hex").toUpperCase());
      }
      rmSync(tmp, { force: true });
      if (team && t !== team) continue;
      if (expires && new Date(expires) < new Date()) continue;
      const pattern = appId.slice(appId.indexOf(".") + 1);
      if (pattern === bundleId || (pattern.endsWith("*") && bundleId.startsWith(pattern.slice(0, -1)))) {
        const identity = certs.find((c) => have.has(c));
        if (!identity) continue; // no private key here for this profile's certificates
        return { path, entitlements: { ...ent, "application-identifier": `${t}.${bundleId}` }, identity };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- simulator

export function bootedSimulator(prefer?: string): string {
  const list = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" })).devices as Record<string, { udid: string; name: string; state: string }[]>;
  const all = Object.entries(list).filter(([rt]) => rt.includes("iOS")).flatMap(([, ds]) => ds);
  const booted = all.find((d) => d.state === "Booted" && (!prefer || d.name === prefer || d.udid === prefer));
  if (booted) return booted.udid;
  const pick = all.find((d) => d.name === prefer || d.udid === prefer) ?? all.find((d) => /iPhone/.test(d.name));
  if (!pick) fail("no iOS simulator: install one in Xcode › Settings › Components");
  step("booting", pick.name);
  spawnSync("xcrun", ["simctl", "boot", pick.udid], { stdio: "ignore" });
  spawnSync("xcrun", ["simctl", "bootstatus", pick.udid, "-b"], { stdio: "ignore" });
  return pick.udid;
}

export function runOnSimulator(b: IosBuild, args: string[] = [], o: { device?: string; console?: boolean } = {}) {
  const udid = bootedSimulator(o.device);
  execFileSync("xcrun", ["simctl", "install", udid, b.app], { stdio: "inherit" });
  spawnSync("xcrun", ["simctl", "terminate", udid, b.bundleId], { stdio: "ignore" });
  done("installed", udid);
  if (o.console) {
    const p = spawn("xcrun", ["simctl", "launch", "--console-pty", "--terminate-running-process", udid, b.bundleId, ...args], { stdio: "inherit" });
    p.on("exit", (code) => process.exit(code ?? 0));
  } else {
    execFileSync("xcrun", ["simctl", "launch", "--terminate-running-process", udid, b.bundleId, ...args], { stdio: "inherit" });
    warn("logs: xcrun simctl spawn booted log stream --predicate 'subsystem == \"dev.threert\"'");
  }
}

// ---------------------------------------------------------------- device

export function runOnDevice(b: IosBuild, args: string[] = [], o: { device?: string; console?: boolean } = {}) {
  const list = JSON.parse(execFileSync("xcrun", ["devicectl", "list", "devices", "--json-output", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const devices = (list.result?.devices ?? []).filter((d: any) => d.connectionProperties?.tunnelState !== "unavailable" && d.hardwareProperties?.platform === "iOS");
  const dev = devices.find((d: any) => !o.device || d.identifier === o.device || d.deviceProperties?.name === o.device);
  if (!dev) fail("no iPhone connected (unlock it and trust this Mac), or run with --sim");
  execFileSync("xcrun", ["devicectl", "device", "install", "app", "--device", dev.identifier, b.app], { stdio: "inherit" });
  const launch = ["devicectl", "device", "process", "launch", "--terminate-existing", "--device", dev.identifier, ...(o.console ? ["--console"] : []), b.bundleId, ...args];
  const p = spawn("xcrun", launch, { stdio: "inherit" });
  p.on("exit", (code) => process.exit(code ?? 0));
}
