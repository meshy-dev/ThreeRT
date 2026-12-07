// threert doctor: what a build needs, and whether it is here.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dim, green, red, yellow } from "./log.ts";
import { repo, shells } from "./paths.ts";

const has = (cmd: string, args: string[] = ["--version"]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const line = (ok: boolean | null, what: string, detail = "") =>
  console.log(`${ok === null ? yellow("–") : ok ? green("✓") : red("✗")} ${what}${detail ? " " + dim(detail) : ""}`);

export function doctor() {
  const node = Number(process.versions.node.split(".")[0]);
  line(node >= 22, `Node ${process.versions.node}`, node >= 22 ? "" : "22.18 or later");
  line(has("bun") ? true : null, "Bun", "PocketJS interfaces are compiled with it (bun.sh)");
  if (process.platform === "darwin") {
    let xcode = "";
    try { xcode = execFileSync("xcodebuild", ["-version"], { encoding: "utf8" }).split("\n")[0]; } catch { /* */ }
    line(!!xcode, xcode || "Xcode", xcode ? "" : "needed for iOS: install it from the App Store");
    let sims = 0;
    try { sims = (execFileSync("xcrun", ["simctl", "list", "devices", "available"], { encoding: "utf8" }).match(/iPhone/g) ?? []).length; } catch { /* */ }
    line(sims > 0 ? true : null, `iOS simulators: ${sims}`);
  } else line(null, "iOS", "builds need a Mac with Xcode");
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  line(!!sdk && existsSync(sdk) ? true : null, `Android SDK${sdk ? " " + sdk : ""}`, sdk ? "" : "set ANDROID_HOME for Android builds");
  if (sdk) {
    line(existsSync(join(sdk, "build-tools")), "build-tools (aapt2, zipalign, apksigner)");
    line(has("javac", ["-version"]) ? true : null, "javac", "only to rebuild the shell's Java");
  }
  line(existsSync(join(shells, "runtime.js")) || !!repo, repo ? `building shells from ${repo}` : `prebuilt shells in ${shells}`);
}
