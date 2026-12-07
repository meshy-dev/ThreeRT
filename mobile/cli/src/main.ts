#!/usr/bin/env node
// threert: native iOS and Android apps from three.js code.
//
//   threert create <dir>               a new project (three.js + TypeScript)
//   threert dev                        serve the project to ThreeRT Go on your phone (QR code, LAN)
//   threert run ios|android            build, install and start it as an app
//   threert build ios|android          the app, ready to sign and ship
//   threert doctor                     what is installed, what is missing
import { bold, dim, fail } from "./log.ts";
import { loadProject } from "./project.ts";

const HELP = `${bold("threert")} — three.js apps, native on iOS and Android

  threert create <dir> [--template game]  a new project (game: with a PocketJS interface)
  threert dev [--port 8081]            serve it to ThreeRT Go (scan the QR code)
  threert run ios [--device]           build, install, start (a simulator; --device: an iPhone)
  threert run android [--emulator]     build, install, start
  threert build ios|android [--release] [--device] [--aab]   (.ipa for a device, .aab for Google Play)
  threert go ios|android               install ThreeRT Go, the dev client
  threert size ios|android             what the app costs to download and install
  threert doctor

${dim("options: --release (minified)  --console (the app's log)  --target <name|udid> (which simulator or phone)")}`;

const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--port", "--target", "--url", "--dir", "--template"].includes(argv[i - 1])));

async function main() {
  const [cmd, platform] = positional;
  switch (cmd) {
    case "build":
    case "run": {
      const project = loadProject(opt("--dir"));
      const release = flag("--release");
      if (platform === "ios") {
        const ios = await import("./ios.ts");
        const sim = !flag("--device");
        const b = await ios.buildIos(project, { sim, release });
        if (cmd === "run") {
          const args = [...(opt("--url") ? ["-url", opt("--url")!] : []), ...(flag("--bench") ? ["-bench", "1"] : [])];
          if (sim) ios.runOnSimulator(b, args, { device: opt("--target"), console: flag("--console") });
          else ios.runOnDevice(b, args, { device: opt("--target"), console: flag("--console") });
        }
      } else if (platform === "android") {
        const android = await import("./android.ts");
        const b = await android.buildAndroid(project, { release, aab: flag("--aab") });
        if (cmd === "run") android.runAndroid(b, { url: opt("--url"), bench: flag("--bench"), console: flag("--console") });
      } else fail(`${cmd} ios|android`);
      break;
    }
    case "dev": {
      const { dev } = await import("./dev.ts");
      await dev(loadProject(opt("--dir")), { port: Number(opt("--port") ?? 8081) });
      break;
    }
    case "go": {
      const { installGo } = await import("./go.ts");
      await installGo(platform, { sim: !flag("--device") });
      break;
    }
    case "create": {
      const { create } = await import("./create.ts");
      create(platform ?? "my-three-app", opt("--template") ?? "default");
      break;
    }
    case "size": {
      const { size } = await import("./size.ts");
      await size(loadProject(opt("--dir")), platform ?? "ios");
      break;
    }
    case "doctor": {
      const { doctor } = await import("./doctor.ts");
      doctor();
      break;
    }
    default:
      console.log(HELP);
  }
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
