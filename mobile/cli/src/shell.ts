// The shells: one native binary per platform target that every app shares (its app is the
// bundle next to it). Shipped prebuilt with the CLI; in a ThreeRT checkout they are built from
// source here: the core (mobile/host, Rust) for the target, then the platform's own part.
//
//   ios-sim        shells/ios-sim/ThreeRT           (arm64 simulator executable)
//   ios            shells/ios/ThreeRT               (arm64 device executable)
//   android-arm64  shells/android-arm64/libthreert.so + classes.dex
//   runtime        shells/runtime.js                (ThreeRT's runtime: web platform + WebGPU)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { esbuild } from "./bundle.ts";
import { done, fail, kib, step } from "./log.ts";
import { repo, shells } from "./paths.ts";

export type Target = "ios-sim" | "ios" | "android-arm64";

const RUST: Record<Target, string> = {
  "ios-sim": "aarch64-apple-ios-sim",
  ios: "aarch64-apple-ios",
  "android-arm64": "aarch64-linux-android",
};

/** the newest mtime under `p` (files only) */
function newest(p: string): number {
  if (!existsSync(p)) return 0;
  const s = statSync(p);
  if (!s.isDirectory()) return s.mtimeMs;
  let t = 0;
  for (const e of readdirSync(p)) {
    if (e === "target" || e === "node_modules" || e === "out") continue;
    t = Math.max(t, newest(join(p, e)));
  }
  return t;
}
export const older = (out: string, ...srcs: string[]) => !existsSync(out) || statSync(out).mtimeMs < Math.max(...srcs.map(newest));

/** runtime.js: ThreeRT's runtime for every target */
export async function runtimeJs(): Promise<string> {
  const out = join(shells, "runtime.js");
  if (!repo) {
    if (!existsSync(out)) fail(`runtime.js missing from ${shells}`);
    return out;
  }
  if (older(out, join(repo, "runtime", "js"), join(repo, "webgpu", "js"))) {
    mkdirSync(shells, { recursive: true });
    await esbuild.build({
      entryPoints: [join(repo, "webgpu", "js", "index.ts")],
      outfile: out, bundle: true, format: "iife", platform: "neutral", target: "es2022",
      minify: true, legalComments: "none", logLevel: "warning",
    });
    done("runtime.js", kib(statSync(out).size));
  }
  return out;
}

/**
 * The shells come in two builds: **full** (with PocketJS, for apps with an interface and for ThreeRT
 * Go) and **lean** (three.js only: no PocketJS runtime, layout or renderer). An app gets the lean one
 * unless it has a PocketJS interface (`pocket.host.config.ts`); THREERT_SHELL=full|lean overrides.
 */
export type Variant = "full" | "lean";
export const shellFile = (name: string, v: Variant) => (v === "lean" ? name.replace(/(\.so)?$/, "-lean$1") : name);

/** cargo: the core as a static library (iOS) or a shared one (Android) */
export function buildCore(target: Target, env: NodeJS.ProcessEnv = {}, variant: Variant = "full"): string {
  if (!repo) fail("no prebuilt shell for this target and no ThreeRT checkout to build one");
  const triple = RUST[target];
  const kind = target === "android-arm64" ? "cdylib" : "staticlib";
  // each variant in its own target directory: switching does not rebuild the other
  const targetDir = join(repo, "mobile", variant === "lean" ? "target-lean" : "target");
  step(`core for ${target}${variant === "lean" ? " (lean)" : ""}`, "cargo (first build takes a few minutes)");
  const r = spawnSync("cargo", ["rustc", "--release", "-p", "threert-mobile", "--target", triple, "--crate-type", kind, ...(variant === "lean" ? ["--no-default-features"] : [])], {
    cwd: join(repo, "mobile"), stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CARGO_TARGET_DIR: targetDir, ...env },
  });
  if (r.status !== 0) fail(`cargo failed for ${triple}`);
  return join(targetDir, triple, "release", kind === "cdylib" ? "libthreert.so" : "libthreert.a");
}

const IOS_FRAMEWORKS = ["UIKit", "Foundation", "QuartzCore", "Metal", "JavaScriptCore", "CoreGraphics", "CoreText", "ImageIO", "CoreFoundation", "Security", "CFNetwork", "AudioToolbox"];

/** the iOS shell executable (`ThreeRT`) for the simulator or a device */
export function iosShell(target: "ios" | "ios-sim", variant: Variant = "full"): string {
  const dir = join(shells, target);
  const exe = join(dir, shellFile("ThreeRT", variant));
  if (!repo) {
    if (!existsSync(exe)) fail(`no prebuilt iOS shell at ${exe}`);
    return exe;
  }
  const lib = buildCore(target, {}, variant);
  const src = join(repo, "mobile", "ios", "Shell.m");
  if (!older(exe, lib, src)) return exe;
  mkdirSync(dir, { recursive: true });
  const sdk = target === "ios" ? "iphoneos" : "iphonesimulator";
  const min = target === "ios" ? "-miphoneos-version-min=16.0" : "-mios-simulator-version-min=16.0";
  step(`linking the ${target} shell`);
  execFileSync("xcrun", [
    "-sdk", sdk, "clang", "-arch", "arm64", min, "-fobjc-arc", "-Os", "-flto",
    src, lib, "-o", exe, "-dead_strip", "-Wl,-x",
    ...IOS_FRAMEWORKS.flatMap((f) => ["-framework", f]), "-lc++", "-lresolv", "-lcompression",
  ], { stdio: "inherit" });
  done(`${target} shell${variant === "lean" ? " (lean)" : ""}`, kib(statSync(exe).size));
  return exe;
}
