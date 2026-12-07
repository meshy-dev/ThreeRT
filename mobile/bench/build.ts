// Builds the benchmark scenes and the WebView shells that ship them.
//
//   node build.ts scenes            out/scenes/<id>/{index.html,app.js,assets/}
//   node build.ts ios-min           out/apps/ios-sim/min-<id>.app (+ .ipa)       xcrun clang, no Xcode project
//   node build.ts android-min       out/apps/android/min-<id>.apk                 javac, d8, aapt2, no Gradle
//   node build.ts cap-ios           out/apps/ios-sim/cap-<id>.app (+ .ipa)       Capacitor 9, xcodebuild Release
//   node build.ts cap-android       out/apps/android/cap-<id>.apk                 Capacitor 9, Gradle assembleRelease
//   node build.ts all               all of the above, then out/apps.json
//   node build.ts descriptors       only out/apps.json (app descriptors for run.ts)
//
// Options: --scenes cube,helmet,game

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = dirname(fileURLToPath(import.meta.url));
const OUT = join(ROOT, "out");
const ALL_SCENES = ["cube", "helmet", "game"];
const ANDROID_HOME = process.env.ANDROID_HOME ?? "/opt/homebrew/share/android-commandlinetools";
const BUILD_TOOLS = join(ANDROID_HOME, "build-tools", process.env.BENCH_BUILD_TOOLS ?? "36.0.0");
const ANDROID_PLATFORM = join(ANDROID_HOME, "platforms", process.env.BENCH_ANDROID_PLATFORM ?? "android-36", "android.jar");
const IOS_MIN_VERSION = "17.0";
const ANDROID_MIN_SDK = 26;
const ANDROID_TARGET_SDK = 35;

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const scenes = option("--scenes")?.split(",") ?? ALL_SCENES;
const steps = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));

function run(cmd: string, argv: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; quiet?: boolean } = {}): string {
  console.log(`$ ${[cmd, ...argv].map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  const out = execFileSync(cmd, argv, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? process.env,
    encoding: "utf8",
    stdio: opts.quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "inherit"],
    maxBuffer: 256 << 20,
  });
  return out;
}

function fresh(dir: string): string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

// --- scenes --------------------------------------------------------------------------------

// The addons (GLTFLoader, OrbitControls, ...) import from bare "three". Left alone, that pulls the
// WebGL build (three.module.js, ~160 KiB minified) in next to three.webgpu.js. The three.js WebGPU
// examples map "three" to three.webgpu.js in their import map; this is the bundler equivalent

// DamagedHelmet (Khronos glTF-Sample-Assets; CC BY 4.0 + CC BY-NC 4.0, see the LICENSE beside it) is
// fetched, not committed: the same bytes every time, checked by hash.
const HELMET = { url: "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models/DamagedHelmet/glTF-Binary/DamagedHelmet.glb", sha256: "a1e3b04de97b11de564ce6e53b95f02954a297f0008183ac63a4f5974f6b32d8" };
async function fetchHelmet() {
  const file = join(import.meta.dirname, "scenes", "helmet", "assets", "DamagedHelmet.glb");
  const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
  if (existsSync(file) && hash(readFileSync(file)) === HELMET.sha256) return;
  const res = await fetch(HELMET.url);
  if (!res.ok) throw new Error(`DamagedHelmet: HTTP ${res.status}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (hash(buf) !== HELMET.sha256) throw new Error("DamagedHelmet: unexpected content (hash)");
  writeFileSync(file, buf);
}
// (Vite: resolve.alias { find: /^three$/, replacement: "three/webgpu" }).
const threeWebgpu: esbuild.Plugin = {
  name: "three-webgpu",
  setup(build) {
    build.onResolve({ filter: /^three$/ }, (a) =>
      build.resolve("three/webgpu", { kind: a.kind, resolveDir: a.resolveDir }).then((r) => ({ path: r.path })),
    );
  },
};

async function buildScenes(): Promise<void> {
  const template = readFileSync(join(ROOT, "scenes/index.html"), "utf8");
  for (const id of scenes) {
    const dir = fresh(join(OUT, "scenes", id));
    const result = await esbuild.build({
      entryPoints: [join(ROOT, "scenes", id, "main.ts")],
      outfile: join(dir, "app.js"),
      bundle: true,
      format: "iife",
      minify: true,
      target: "es2022",
      legalComments: "none",
      metafile: true,
      logLevel: "warning",
      plugins: [threeWebgpu],
    });
    writeFileSync(join(OUT, "scenes", `${id}.meta.json`), JSON.stringify(result.metafile));
    writeFileSync(join(dir, "index.html"), template.replace("{{title}}", id));
    if (id === "helmet") await fetchHelmet();
    const assets = join(ROOT, "scenes", id, "assets");
    if (existsSync(assets)) cpSync(assets, join(dir, "assets"), { recursive: true });
    console.log(`scene ${id}: app.js ${kib(statSync(join(dir, "app.js")).size)}, total ${kib(du(dir))}`);
  }
}

// --- iOS: minimal Objective-C shell ---------------------------------------------------------

const IOS_SHELL = join(ROOT, "shells/ios-minimal");

function iosMinimal(): void {
  const build = fresh(join(OUT, "build/ios-min"));
  const binary = join(build, "BenchShell");
  run("xcrun", [
    "-sdk", "iphonesimulator", "clang",
    "-target", `arm64-apple-ios${IOS_MIN_VERSION}-simulator`,
    "-fobjc-arc", "-Os", "-Wall", "-Werror",
    "-framework", "UIKit", "-framework", "WebKit",
    "-o", binary, join(IOS_SHELL, "main.m"),
  ]);
  run("xcrun", ["strip", "-x", binary]);
  for (const id of scenes) {
    const name = `min-${id}`;
    const app = fresh(join(OUT, "apps/ios-sim", `${name}.app`));
    cpSync(binary, join(app, "BenchShell"));
    const plist = readFileSync(join(IOS_SHELL, "Info.plist"), "utf8")
      .replaceAll("$(BUNDLE_ID)", `dev.threert.bench.min.${id}`)
      .replaceAll("$(DISPLAY_NAME)", `min ${id}`)
      .replaceAll("$(MIN_OS)", IOS_MIN_VERSION)
      .replaceAll("$(PLATFORM)", "iPhoneSimulator");
    writeFileSync(join(app, "Info.plist"), plist);
    run("plutil", ["-convert", "binary1", join(app, "Info.plist")]);
    writeFileSync(join(app, "PkgInfo"), "APPL????");
    cpSync(join(OUT, "scenes", id), join(app, "web"), { recursive: true });
    run("codesign", ["--force", "--sign", "-", "--timestamp=none", app]);
    ipa(app, join(OUT, "apps/ios-sim", `${name}.ipa`));
  }
}

/** Zips `Payload/<name>.app` the way an .ipa is laid out. */
function ipa(app: string, out: string): void {
  const stage = fresh(join(OUT, "build/ipa-stage"));
  mkdirSync(join(stage, "Payload"));
  run("ditto", [app, join(stage, "Payload", app.split("/").pop()!)]);
  rmSync(out, { force: true });
  run("zip", ["-qry", "-X", out, "Payload"], { cwd: stage });
}

// --- Android: minimal Java shell -------------------------------------------------------------

const ANDROID_SHELL = join(ROOT, "shells/android-minimal");

function keystore(): string {
  const ks = join(OUT, "keys/bench.keystore");
  if (!existsSync(ks)) {
    mkdirSync(dirname(ks), { recursive: true });
    run("keytool", [
      "-genkeypair", "-keystore", ks, "-storepass", "android", "-keypass", "android", "-alias", "bench",
      "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000", "-dname", "CN=ThreeRT bench, O=ThreeRT",
    ], { quiet: true });
  }
  return ks;
}

function signApk(unsigned: string, out: string): void {
  const aligned = `${unsigned}.aligned`;
  run(join(BUILD_TOOLS, "zipalign"), ["-P", "16", "-f", "4", unsigned, aligned]);
  run(join(BUILD_TOOLS, "apksigner"), [
    "sign", "--ks", keystore(), "--ks-pass", "pass:android", "--ks-key-alias", "bench", "--out", out, aligned,
  ]);
  rmSync(`${out}.idsig`, { force: true });
}

function androidMinimal(): void {
  const build = fresh(join(OUT, "build/android-min"));
  const classes = join(build, "classes");
  mkdirSync(classes);
  const sources = readdirSync(join(ANDROID_SHELL, "src"), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".java"))
    .map((f) => join(ANDROID_SHELL, "src", f));
  run("javac", ["--release", "11", "-classpath", ANDROID_PLATFORM, "-d", classes, "-Xlint:-options", ...sources]);
  const classFiles = readdirSync(classes, { recursive: true }).map(String).filter((f) => f.endsWith(".class"));
  run(join(BUILD_TOOLS, "d8"), [
    "--release", "--min-api", String(ANDROID_MIN_SDK), "--lib", ANDROID_PLATFORM, "--output", build,
    ...classFiles.map((f) => join(classes, f)),
  ]);
  for (const id of scenes) {
    const name = `min-${id}`;
    const stage = fresh(join(build, id));
    const manifest = readFileSync(join(ANDROID_SHELL, "AndroidManifest.xml"), "utf8")
      .replaceAll("$(PACKAGE)", `dev.threert.bench.min.${id}`)
      .replaceAll("$(LABEL)", `min ${id}`);
    writeFileSync(join(stage, "AndroidManifest.xml"), manifest);
    cpSync(join(OUT, "scenes", id), join(stage, "assets/web"), { recursive: true });
    const unsigned = join(stage, "unsigned.apk");
    run(join(BUILD_TOOLS, "aapt2"), [
      "link", "-o", unsigned, "-I", ANDROID_PLATFORM, "--manifest", join(stage, "AndroidManifest.xml"),
      "-A", join(stage, "assets"), "--min-sdk-version", String(ANDROID_MIN_SDK),
      "--target-sdk-version", String(ANDROID_TARGET_SDK), "--version-code", "1", "--version-name", "1.0",
    ]);
    run("zip", ["-qj", unsigned, join(build, "classes.dex")]);
    const out = join(OUT, "apps/android", `${name}.apk`);
    mkdirSync(dirname(out), { recursive: true });
    signApk(unsigned, out);
  }
}

// --- Capacitor ------------------------------------------------------------------------------

const CAP = join(ROOT, "shells/capacitor");

function capSync(id: string, platform: "ios" | "android"): void {
  run("npx", ["cap", "sync", platform], { env: { ...process.env, BENCH_SCENE: id, CI: "1" } });
}

function capIos(): void {
  for (const id of scenes) {
    capSync(id, "ios");
    const derived = join(OUT, "build/cap-ios", id);
    run("xcodebuild", [
      "-project", join(CAP, "ios/App/App.xcodeproj"), "-scheme", "App", "-configuration", "Release",
      "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", derived,
      "-quiet", `PRODUCT_BUNDLE_IDENTIFIER=dev.threert.bench.cap.${id}`, `INFOPLIST_KEY_CFBundleDisplayName=cap ${id}`,
      "CODE_SIGN_IDENTITY=-", "CODE_SIGNING_REQUIRED=NO", "build",
    ]);
    const built = join(derived, "Build/Products/Release-iphonesimulator/App.app");
    const app = fresh(join(OUT, "apps/ios-sim", `cap-${id}.app`));
    rmSync(app, { recursive: true });
    run("ditto", [built, app]);
    ipa(app, join(OUT, "apps/ios-sim", `cap-${id}.ipa`));
  }
}

function capAndroid(): void {
  const javaHome = process.env.BENCH_GRADLE_JAVA_HOME ?? "/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home";
  for (const id of scenes) {
    capSync(id, "android");
    run("./gradlew", ["--console=plain", "-q", `-PbenchAppId=dev.threert.bench.cap.${id}`, ":app:assembleRelease"], {
      cwd: join(CAP, "android"),
      env: { ...process.env, JAVA_HOME: javaHome, ANDROID_HOME },
    });
    const unsigned = join(CAP, "android/app/build/outputs/apk/release/app-release-unsigned.apk");
    const out = join(OUT, "apps/android", `cap-${id}.apk`);
    mkdirSync(dirname(out), { recursive: true });
    const copy = join(OUT, "build", `cap-${id}-unsigned.apk`);
    cpSync(unsigned, copy);
    signApk(copy, out);
  }
}

// --- descriptors ----------------------------------------------------------------------------

function descriptors(): void {
  const apps: Record<string, unknown>[] = [];
  for (const shell of ["min", "cap"] as const) {
    for (const id of ALL_SCENES) {
      const ios = join(OUT, "apps/ios-sim", `${shell}-${id}.app`);
      if (existsSync(ios)) {
        apps.push({
          name: `ios-${shell}-${id}`,
          platform: "ios-sim",
          shell: shell === "min" ? "webview-minimal" : "capacitor",
          scene: id,
          id: `dev.threert.bench.${shell}.${id}`,
          app: relative(ROOT, ios),
          download: relative(ROOT, `${ios.slice(0, -4)}.ipa`),
        });
      }
      const apk = join(OUT, "apps/android", `${shell}-${id}.apk`);
      if (existsSync(apk)) {
        apps.push({
          name: `android-${shell}-${id}`,
          platform: "android",
          shell: shell === "min" ? "webview-minimal" : "capacitor",
          scene: id,
          id: `dev.threert.bench.${shell}.${id}`,
          app: relative(ROOT, apk),
          activity: shell === "min" ? "dev.threert.bench.MainActivity" : "dev.threert.bench.cap.MainActivity",
        });
      }
    }
  }
  writeFileSync(join(OUT, "apps.json"), `${JSON.stringify(apps, null, 2)}\n`);
  console.log(`out/apps.json: ${apps.length} apps`);
}

// --- helpers --------------------------------------------------------------------------------

function du(path: string): number {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((n, f) => n + du(join(path, f)), 0);
}

function kib(n: number): string {
  return `${(n / 1024).toFixed(1)} KiB`;
}

const all = ["scenes", "ios-min", "android-min", "cap-ios", "cap-android"];
const todo = steps.includes("all") ? [...all, "descriptors"] : steps;
if (todo.length === 0) {
  console.error(`usage: node build.ts <${[...all, "descriptors", "all"].join("|")}>... [--scenes ${ALL_SCENES.join(",")}]`);
  process.exit(2);
}
for (const step of todo) {
  if (step === "scenes") await buildScenes();
  else if (step === "ios-min") iosMinimal();
  else if (step === "android-min") androidMinimal();
  else if (step === "cap-ios") capIos();
  else if (step === "cap-android") capAndroid();
  else if (step === "descriptors") descriptors();
  else throw new Error(`unknown step ${step}`);
}
if (!todo.includes("descriptors")) descriptors();
