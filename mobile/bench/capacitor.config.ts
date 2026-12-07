// One Capacitor 9 project (shells/capacitor/{ios,android}) ships whichever scene BENCH_SCENE names:
// `BENCH_SCENE=helmet npx cap sync` copies out/scenes/helmet into the native projects. build.ts sets
// the per-scene bundle id / applicationId on the xcodebuild and Gradle command lines.
import type { CapacitorConfig } from "@capacitor/cli";

const scene = process.env.BENCH_SCENE ?? "cube";

const config: CapacitorConfig = {
  appId: "dev.threert.bench.cap",
  appName: "BenchCap",
  webDir: `out/scenes/${scene}`,
  ios: { path: "shells/capacitor/ios" },
  android: { path: "shells/capacitor/android" },
};

export default config;
