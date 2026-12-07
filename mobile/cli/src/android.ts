// Android: the APK (the shared shell: classes.dex + libthreert.so, a manifest for this app, its
// files as assets), aligned and signed, without Gradle: aapt2, zipalign and apksigner from the
// SDK's build-tools. Installed and started over adb.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { bundleApp, dirSize, variantFor } from "./bundle.ts";
import { bold, dim, done, fail, kib, step } from "./log.ts";
import { cli, repo, shells } from "./paths.ts";
import type { Project } from "./project.ts";
import { buildCore, older, runtimeJs, shellFile, type Variant } from "./shell.ts";

export const GO_PACKAGE = "dev.threert.go";
const TARGET_SDK = 35;

export function sdk(): string {
  const d = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), "Library", "Android", "sdk");
  if (!existsSync(d)) fail("Android SDK not found: set ANDROID_HOME");
  return d;
}
const newest = (dir: string) => readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1)!;
const buildTools = () => join(sdk(), "build-tools", newest(join(sdk(), "build-tools")));
const androidJar = () => {
  const p = join(sdk(), "platforms");
  const want = existsSync(join(p, `android-${TARGET_SDK}`)) ? `android-${TARGET_SDK}` : newest(p);
  return join(p, want, "android.jar");
};
export const adb = () => join(sdk(), "platform-tools", "adb");

// ---------------------------------------------------------------- the shell

/** The JavaScriptCore for Android the core links (mobile/android/jsc): its directory, or null. */
function jscLib(): string | null {
  const env = process.env.THREERT_ANDROID_JSC;
  if (env && existsSync(env)) return env;
  if (repo) {
    const built = join(repo, "mobile", "android", "jsc", "out", "arm64-v8a");
    if (existsSync(join(built, "libjsc.so")) || existsSync(join(built, "libJavaScriptCore.a"))) return built;
  }
  return null;
}

/** shells/android-arm64: classes.dex (every app's Java), libthreert.so (+ libjsc.so) */
export function androidShell(variant: Variant = "full"): string {
  const dir = join(shells, "android-arm64");
  const lib = shellFile("libthreert.so", variant);
  if (!repo) {
    if (!existsSync(join(dir, lib))) fail(`no prebuilt Android shell at ${join(dir, lib)}`);
    return dir;
  }
  mkdirSync(dir, { recursive: true });
  // the Java part
  const java = join(repo, "mobile", "android", "java");
  const dex = join(dir, "classes.dex");
  if (older(dex, java)) {
    step("Android shell (Java)");
    const classes = join(dir, "classes");
    rmSync(classes, { recursive: true, force: true });
    mkdirSync(classes, { recursive: true });
    const srcs = execFileSync("find", [java, "-name", "*.java"], { encoding: "utf8" }).trim().split("\n");
    execFileSync("javac", ["-source", "11", "-target", "11", "-nowarn", "-Xlint:-options", "-classpath", androidJar(), "-d", classes, ...srcs], { stdio: "inherit" });
    const files = execFileSync("find", [classes, "-name", "*.class"], { encoding: "utf8" }).trim().split("\n");
    execFileSync(join(buildTools(), "d8"), ["--release", "--min-api", "29", "--lib", androidJar(), "--output", dir, ...files], { stdio: "inherit" });
    done("classes.dex", kib(statSync(dex).size));
  }
  // the engine
  const jsc = jscLib();
  if (!jsc) fail("no JavaScriptCore for Android: build it (mobile/android/jsc) or set THREERT_ANDROID_JSC to a directory with libjsc.so");
  if (existsSync(join(jsc, "libjsc.so")) && older(join(dir, "libjsc.so"), join(jsc, "libjsc.so"))) {
    copyFileSync(join(jsc, "libjsc.so"), join(dir, "libjsc.so"));
    done("libjsc.so", kib(statSync(join(dir, "libjsc.so")).size));
  }
  // the core
  const ndkRoot = join(sdk(), "ndk", newest(join(sdk(), "ndk")));
  const bin = join(ndkRoot, "toolchains", "llvm", "prebuilt", "darwin-x86_64", "bin");
  const so = buildCore("android-arm64", {
    CC_aarch64_linux_android: join(bin, "aarch64-linux-android29-clang"),
    AR_aarch64_linux_android: join(bin, "llvm-ar"),
    CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER: join(bin, "aarch64-linux-android29-clang"),
    RUSTFLAGS: `--cfg pocket_guest_jsc_linux -L ${jsc} -l jsc`,
  }, variant);
  if (older(join(dir, lib), so)) {
    copyFileSync(so, join(dir, lib));
    done(`android-arm64 shell${variant === "lean" ? " (lean)" : ""}`, `${lib} ${kib(statSync(join(dir, lib)).size)}`);
  }
  return dir;
}

// ---------------------------------------------------------------- the APK

export interface AndroidBuild {
  apk: string;
  pkg: string;
}
export interface AndroidOptions {
  release: boolean;
  /** also an Android App Bundle (.aab), what Google Play takes */
  aab?: boolean;
  appDir?: string;
  go?: boolean;
  bench?: boolean;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function manifest(project: Project, pkg: string, o: AndroidOptions): string {
  const orient = { portrait: "userPortrait", landscape: "userLandscape", any: "fullUser" }[project.orientation];
  const meta = [
    ["dev.threert.fps", String(project.fps)],
    ...(o.go ? [["dev.threert.go", "true"]] : []),
    ...(o.bench ? [["dev.threert.bench", "true"]] : []),
  ].map(([k, v]) => `    <meta-data android:name="${k}" android:value="${v}"/>`).join("\n");
  const deepLink = o.go ? `
      <intent-filter>
        <action android:name="android.intent.action.VIEW"/>
        <category android:name="android.intent.category.DEFAULT"/>
        <category android:name="android.intent.category.BROWSABLE"/>
        <data android:scheme="threert"/>
      </intent-filter>` : "";
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="${pkg}" android:versionCode="${project.build}" android:versionName="${esc(project.version)}">
  <uses-sdk android:minSdkVersion="${project.android.minSdk}" android:targetSdkVersion="${TARGET_SDK}"/>
  <uses-permission android:name="android.permission.INTERNET"/>
  <uses-feature android:name="android.hardware.vulkan.version" android:version="0x401000" android:required="false"/>
  <application android:label="${esc(project.name)}" android:icon="@mipmap/ic_launcher" android:hasCode="true" android:extractNativeLibs="false" android:allowBackup="false"
      android:theme="@android:style/Theme.DeviceDefault.NoActionBar.Fullscreen" android:usesCleartextTraffic="true">
${meta}
    <activity android:name="dev.threert.Shell" android:exported="true" android:launchMode="singleTask" android:screenOrientation="${orient}"
        android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboard|keyboardHidden|navigation|uiMode|density"
        android:windowSoftInputMode="adjustNothing" android:resizeableActivity="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN"/>
        <category android:name="android.intent.category.LAUNCHER"/>
      </intent-filter>${deepLink}
    </activity>
  </application>
</manifest>
`;
}

function keystore(): { path: string; pass: string } {
  const path = process.env.THREERT_ANDROID_KEYSTORE ?? join(homedir(), ".threert", "debug.keystore");
  const pass = process.env.THREERT_ANDROID_KEYSTORE_PASS ?? "android";
  if (!existsSync(path)) {
    mkdirSync(join(path, ".."), { recursive: true });
    execFileSync("keytool", ["-genkeypair", "-keystore", path, "-storepass", pass, "-keypass", pass, "-alias", "threert", "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000", "-dname", "CN=ThreeRT Debug"], { stdio: "ignore" });
  }
  return { path, pass };
}

export async function buildAndroid(project: Project, o: AndroidOptions): Promise<AndroidBuild> {
  const variant = variantFor(project, o.appDir);
  const shell = androidShell(variant);
  const runtime = await runtimeJs();
  const pkg = project.android.package;
  const out = join(project.root, "build", "android");
  const stage = join(out, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "assets"), { recursive: true });
  if (o.appDir) execFileSync("cp", ["-R", o.appDir, join(stage, "assets", "app")]);
  else {
    step("bundling", project.entry);
    const b = await bundleApp(project, join(stage, "assets", "app"), { minify: o.release });
    done("app.js", `${kib(b.bytes)} in ${b.ms.toFixed(0)} ms`);
  }
  copyFileSync(runtime, join(stage, "assets", "runtime.js"));
  writeFileSync(join(stage, "AndroidManifest.xml"), manifest(project, pkg, o));

  const bt = buildTools();
  // the launcher icon: the project's 1024 px PNG scaled per density (sips), compiled by aapt2
  const icon = project.icon ? join(project.root, project.icon) : join(cli, "assets", "icon.png");
  const res = join(stage, "res");
  for (const [dpi, px] of [["mdpi", 48], ["hdpi", 72], ["xhdpi", 96], ["xxhdpi", 144], ["xxxhdpi", 192]] as const) {
    mkdirSync(join(res, `mipmap-${dpi}`), { recursive: true });
    execFileSync("sips", ["-z", String(px), String(px), icon, "--out", join(res, `mipmap-${dpi}`, "ic_launcher.png")], { stdio: "ignore" });
  }
  const flat = join(stage, "res.zip");
  execFileSync(join(bt, "aapt2"), ["compile", "--dir", res, "-o", flat]);
  const unsigned = join(stage, "app.unsigned.apk");
  execFileSync(join(bt, "aapt2"), ["link", "-o", unsigned, "--manifest", join(stage, "AndroidManifest.xml"), "-I", androidJar(), "-A", join(stage, "assets"), "-R", flat, "--auto-add-overlay", "--min-sdk-version", String(project.android.minSdk), "--target-sdk-version", String(TARGET_SDK)], { stdio: "inherit" });
  // the dex compressed, the native libraries stored (loaded straight from the APK, page-aligned)
  mkdirSync(join(stage, "z", "lib", "arm64-v8a"), { recursive: true });
  copyFileSync(join(shell, "classes.dex"), join(stage, "z", "classes.dex"));
  copyFileSync(join(shell, shellFile("libthreert.so", variant)), join(stage, "z", "lib", "arm64-v8a", "libthreert.so"));
  if (existsSync(join(shell, "libjsc.so"))) copyFileSync(join(shell, "libjsc.so"), join(stage, "z", "lib", "arm64-v8a", "libjsc.so"));
  execFileSync("zip", ["-q", "-9", unsigned, "classes.dex"], { cwd: join(stage, "z") });
  execFileSync("zip", ["-q", "-0", "-r", unsigned, "lib"], { cwd: join(stage, "z") });
  const aligned = join(stage, "app.aligned.apk");
  execFileSync(join(bt, "zipalign"), ["-f", "-P", "16", "4", unsigned, aligned]);
  const apk = join(out, `${project.name.replace(/[^\w.-]+/g, "")}.apk`);
  const ks = keystore();
  execFileSync(join(bt, "apksigner"), ["sign", "--ks", ks.path, "--ks-pass", `pass:${ks.pass}`, "--key-pass", `pass:${ks.pass}`, "--out", apk, aligned], { stdio: "inherit" });
  rmSync(apk + ".idsig", { force: true });
  done(`${bold(project.name)}.apk`, `${kib(statSync(apk).size)} ${dim(apk)} ${dim(`(${kib(dirSize(join(stage, "assets")))} of assets)`)}`);
  if (o.aab) buildBundle(project, stage, flat, join(out, `${project.name.replace(/[^\w.-]+/g, "")}.aab`), ks);
  return { apk, pkg };
}

// ---------------------------------------------------------------- the App Bundle (Google Play)

/** Google's bundletool, as installed (`brew install bundletool`, or THREERT_BUNDLETOOL: a command or a .jar) */
function bundletool(): string[] {
  const env = process.env.THREERT_BUNDLETOOL;
  if (env) return env.endsWith(".jar") ? ["java", "-jar", env] : [env];
  if (spawnSync("bundletool", ["version"], { stdio: "ignore" }).status === 0) return ["bundletool"];
  fail("an .aab needs Google's bundletool: brew install bundletool (or set THREERT_BUNDLETOOL)");
}

/** base module (aapt2's proto format) → bundletool build-bundle → jarsigner */
function buildBundle(project: Project, stage: string, flat: string, aab: string, ks: { path: string; pass: string }) {
  const proto = join(stage, "base.proto.apk");
  execFileSync(join(buildTools(), "aapt2"), ["link", "--proto-format", "-o", proto, "--manifest", join(stage, "AndroidManifest.xml"), "-I", androidJar(), "-A", join(stage, "assets"), "-R", flat, "--auto-add-overlay", "--min-sdk-version", String(project.android.minSdk), "--target-sdk-version", String(TARGET_SDK)]);
  // a module: manifest/, res/, resources.pb, assets/, dex/, lib/
  const mod = join(stage, "module");
  rmSync(mod, { recursive: true, force: true });
  mkdirSync(mod, { recursive: true });
  execFileSync("unzip", ["-q", proto, "-d", mod]);
  mkdirSync(join(mod, "manifest"), { recursive: true });
  execFileSync("mv", [join(mod, "AndroidManifest.xml"), join(mod, "manifest", "AndroidManifest.xml")]);
  mkdirSync(join(mod, "dex"), { recursive: true });
  copyFileSync(join(stage, "z", "classes.dex"), join(mod, "dex", "classes.dex"));
  execFileSync("cp", ["-R", join(stage, "z", "lib"), join(mod, "lib")]);
  const base = join(stage, "base.zip");
  rmSync(base, { force: true });
  execFileSync("zip", ["-q", "-r", base, "."], { cwd: mod });
  rmSync(aab, { force: true });
  const [cmd, ...pre] = bundletool();
  execFileSync(cmd, [...pre, "build-bundle", `--modules=${base}`, `--output=${aab}`], { stdio: "inherit" });
  execFileSync("jarsigner", ["-keystore", ks.path, "-storepass", ks.pass, "-keypass", ks.pass, "-sigalg", "SHA256withRSA", "-digestalg", "SHA-256", aab, "threert"], { stdio: "ignore" });
  done(`${bold(project.name)}.aab`, `${kib(statSync(aab).size)} ${dim(aab)}`);
}

// ---------------------------------------------------------------- devices

export function pickDevice(): string {
  const want = process.env.THREERT_ANDROID_SERIAL ?? process.env.ANDROID_SERIAL;
  if (want) return want;
  const lines = execFileSync(adb(), ["devices"], { encoding: "utf8" }).split("\n").slice(1).filter((l) => /\tdevice$/.test(l));
  if (!lines.length) fail("no Android device or emulator (adb devices): plug one in with USB debugging, or start an emulator");
  return lines[0].split("\t")[0];
}

export function runAndroid(b: AndroidBuild, o: { url?: string; bench?: boolean; console?: boolean }) {
  const serial = pickDevice();
  execFileSync(adb(), ["-s", serial, "install", "-r", "-t", b.apk], { stdio: ["ignore", "ignore", "inherit"] });
  done("installed", serial);
  spawnSync(adb(), ["-s", serial, "shell", "am", "force-stop", b.pkg]);
  const args = ["-s", serial, "shell", "am", "start", "-n", `${b.pkg}/dev.threert.Shell`, ...(o.url ? ["--es", "url", o.url] : []), ...(o.bench ? ["--ez", "bench", "true"] : [])];
  execFileSync(adb(), args, { stdio: "ignore" });
  done("started", b.pkg);
  if (o.console) {
    spawnSync(adb(), ["-s", serial, "logcat", "-c"]);
    spawn(adb(), ["-s", serial, "logcat", "-v", "brief", "ThreeRT:V", "*:S"], { stdio: "inherit" });
  }
}
