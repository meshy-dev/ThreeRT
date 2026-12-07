// threert size ios|android: what the app costs to download and to install, part by part.
//   download = the store's compressed package (.ipa = zipped .app; .apk as built)
//   install  = the files on the device (an APK's stored native libraries count once)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { bold, dim, kib } from "./log.ts";
import type { Project } from "./project.ts";

function files(dir: string, base = dir): { rel: string; bytes: number; z: number }[] {
  const out: { rel: string; bytes: number; z: number }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p, base));
    else {
      const buf = readFileSync(p);
      out.push({ rel: p.slice(base.length + 1), bytes: buf.length, z: deflateRawSync(buf, { level: 9 }).length });
    }
  }
  return out;
}

function table(rows: [string, number, number][], total: [number, number]) {
  const w = Math.max(...rows.map((r) => r[0].length), 10);
  console.log(`  ${"part".padEnd(w)}  ${"installed".padStart(11)}  ${"download".padStart(11)}`);
  for (const [name, a, b] of rows) console.log(`  ${name.padEnd(w)}  ${kib(a).padStart(11)}  ${kib(b).padStart(11)}`);
  console.log(`  ${bold("total".padEnd(w))}  ${bold(kib(total[0]).padStart(11))}  ${bold(kib(total[1]).padStart(11))}`);
}

export async function size(project: Project, platform: string) {
  if (platform === "ios") {
    const { buildIos } = await import("./ios.ts");
    const b = await buildIos(project, { sim: false, release: true, adhoc: true });
    const f = files(b.app);
    const group = (r: string) => (r === "ThreeRT" ? "shell (ThreeRT executable)" : r === "runtime.js" ? "runtime.js" : r === "app/app.js" ? "app.js" : r.startsWith("app/") ? "assets" : "bundle metadata");
    const rows = new Map<string, [number, number]>();
    for (const x of f) { const g = group(x.rel); const v = rows.get(g) ?? [0, 0]; rows.set(g, [v[0] + x.bytes, v[1] + x.z]); }
    const ipaDir = join(tmpdir(), `threert-ipa-${process.pid}`);
    rmSync(ipaDir, { recursive: true, force: true });
    mkdirSync(join(ipaDir, "Payload"), { recursive: true });
    execFileSync("cp", ["-R", b.app, join(ipaDir, "Payload")]);
    const ipa = join(project.root, "build", "ios", `${project.name.replace(/[^\w.-]+/g, "")}.ipa`);
    rmSync(ipa, { force: true });
    execFileSync("zip", ["-q", "-r", "-9", ipa, "Payload"], { cwd: ipaDir });
    rmSync(ipaDir, { recursive: true, force: true });
    console.log(`\n${bold(project.name)} for iOS ${dim("(arm64, release)")}`);
    table([...rows.entries()].map(([k, v]) => [k, v[0], v[1]]), [f.reduce((a, x) => a + x.bytes, 0), statSync(ipa).size]);
    console.log(dim(`  download = the .ipa (${ipa}); the App Store's own compression is close to it`));
  } else if (platform === "android") {
    const { buildAndroid } = await import("./android.ts");
    const b = await buildAndroid(project, { release: true });
    const list = execFileSync("unzip", ["-lv", b.apk], { encoding: "utf8" }).split("\n");
    const rows = new Map<string, [number, number]>();
    for (const l of list) {
      const m = /^\s*(\d+)\s+(\S+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(l);
      if (!m) continue;
      const [_, len, , comp, name] = m;
      const g = name.startsWith("lib/") ? `native: ${name.split("/").at(-1)}` : name === "classes.dex" ? "shell (classes.dex)" : name === "assets/runtime.js" ? "runtime.js" : name === "assets/app/app.js" ? "app.js" : name.startsWith("assets/app/") ? "assets" : "manifest, resources, signature";
      const v = rows.get(g) ?? [0, 0];
      rows.set(g, [v[0] + Number(len), v[1] + Number(comp)]);
    }
    // native libraries are stored (loaded from the APK): what a store sends for them is their
    // compressed size, so the download column compresses stored entries
    for (const [k, v] of rows) {
      if (!k.startsWith("native: ")) continue;
      const name = `lib/arm64-v8a/${k.slice(8)}`;
      const raw = execFileSync("unzip", ["-p", b.apk, name], { maxBuffer: 1 << 30 });
      rows.set(k, [v[0], deflateRawSync(raw, { level: 9 }).length]);
    }
    const total: [number, number] = [[...rows.values()].reduce((a, v) => a + v[0], 0), [...rows.values()].reduce((a, v) => a + v[1], 0)];
    console.log(`\n${bold(project.name)} for Android ${dim("(arm64-v8a, release)")}`);
    table([...rows.entries()].map(([k, v]) => [k, v[0], v[1]]), total);
    console.log(dim(`  the .apk file is ${kib(statSync(b.apk).size)}: its native libraries are stored uncompressed (loaded from the APK, page-aligned);`));
    console.log(dim("  the download column is what a store sends (the libraries compressed)"));
  }
}
