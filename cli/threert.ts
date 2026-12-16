#!/usr/bin/env node
// threert: make, run and package one three.js game as an Android and an iOS app.
//
//   threert init <dir> [--name "My Game"] [--id com.example.mygame]
//   threert dev android|ios          the game from a dev server, reloaded on save
//   threert run android|ios          build, install and launch the standalone app
//   threert build android|ios        an installable app: .apk, or .app for the simulator
//   threert bundle                   only the game's script and files (.threert/bundle)
//   threert doctor                   what this machine has for each platform
//
// Options: --project <dir> (default: the current folder), --release, --device <serial|udid>, --port <n>,
// --rebuild, --iphone --identity <name> --profile <file>.
import { relative, resolve } from "node:path";
import { loadManifest } from "./src/manifest.ts";
import { bundle } from "./src/bundle.ts";

const HELP = `threert: package one three.js game as an Android and an iOS app

  threert init <dir> [--name "My Game"] [--id com.example.mygame]
  threert dev android|ios        run the game from a dev server and reload it on save
  threert run android|ios        build, install and launch the standalone app
  threert build android|ios      build an installable app (.apk, or .app for the iOS simulator)
  threert bundle                 bundle the game's script and stage its files
  threert doctor                 check this machine's tools for each platform

Options
  --project <dir>    the game project (default: current folder)
  --release          optimized native code and a minified script, no dev server
  --device <id>      adb serial, or simulator UDID or name (default: the only one connected / booted)
  --port <n>         dev server port (default 8642)
  --rebuild          dev: rebuild and reinstall the development app even if it is current
  --iphone           build ios: for a real iPhone or iPad, with --identity <name> --profile <file>
`;

export interface Args { _: string[]; flags: Map<string, string | true> }

export function parseArgs(argv: string[]): Args {
  const _: string[] = [], flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { _.push(arg); continue; }
    const [key, inline] = arg.slice(2).split("=", 2);
    if (inline !== undefined) flags.set(key, inline);
    else if (["project", "device", "port", "name", "id", "out", "identity", "profile"].includes(key) && argv[i + 1] !== undefined) flags.set(key, argv[++i]);
    else flags.set(key, true);
  }
  return { _, flags };
}

const str = (args: Args, key: string) => { const v = args.flags.get(key); return typeof v === "string" ? v : undefined; };

async function main(argv: string[]) {
  const args = parseArgs(argv);
  const [command, platform] = args._;
  const project = resolve(str(args, "project") ?? ".");
  const release = args.flags.has("release");
  const device = str(args, "device");
  switch (command) {
    case "init": {
      const { init } = await import("./src/init.ts");
      if (!platform) throw new Error("threert init <dir>");
      return init(resolve(platform), { name: str(args, "name"), id: str(args, "id") });
    }
    case "bundle": {
      const m = loadManifest(project);
      const out = await bundle(project, m, { release, out: str(args, "out") });
      console.log(`${out.out}  ·  game.js ${(out.size / 1024).toFixed(0)} KiB  ·  ${out.files} files`);
      return;
    }
    case "build": case "run": case "dev": {
      if (platform !== "android" && platform !== "ios") throw new Error(`threert ${command} android|ios`);
      const target = platform === "android" ? await import("./src/android.ts") : await import("./src/ios.ts");
      const m = loadManifest(project);
      const opts = { release, device, iphone: args.flags.has("iphone"), identity: str(args, "identity"), profile: str(args, "profile") };
      if (opts.iphone && platform !== "ios") throw new Error("--iphone is for threert build ios");
      if (command === "build") {
        const path = await target.build(project, m, opts);
        console.log(`\n${m.name} ${m.version} (${m.build}) → ${relative(process.cwd(), path)}`);
        return;
      }
      if (command === "run") return target.run(project, m, opts);
      const port = Number(str(args, "port") ?? 8642);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be from 1024 to 65535");
      const { dev } = await import("./src/dev.ts");
      return dev(project, m, target, { device, port, rebuild: args.flags.has("rebuild") });
    }
    case "doctor": {
      const { doctor } = await import("./src/doctor.ts");
      return doctor();
    }
    case undefined: case "help": case "--help":
      console.log(HELP);
      return;
    default:
      throw new Error(`Unknown command ${command}\n\n${HELP}`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`threert: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
