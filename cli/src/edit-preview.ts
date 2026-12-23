// Pictures of GLB files, drawn by the desktop host without a window.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bundleOf, bundlePlain, type LiveBuild } from "./edit-build.ts";
import { Session } from "./edit-play.ts";
import { writeWhole } from "./edit-store.ts";
import { REPO } from "./bundle.ts";

export class Preview {
  private readonly out: string;
  private session?: Session;
  private readonly binary: string;
  constructor(binary: string, out: string) { this.binary = binary; this.out = resolve(out); }

  async start(size = "640x480") {
    if (!existsSync(this.binary)) throw new Error(`A preview needs the native desktop host, and there is none at ${this.binary}. Run threert edit play once to build it.`);
    const base = join(REPO, "cli/live-edit/preview"), script = join(this.out, "live.js"), runtime = join(this.out, "live", "runtime.js");
    writeWhole(script, await bundlePlain(join(base, "main.ts"), join(REPO, "cli/live-edit"), this.out));
    writeWhole(runtime, await bundleOf("webgpu/js/index.ts", "neutral", "es2022"));
    writeWhole(join(this.out, "live", "hud.js"), await bundleOf("webgpu/entry/hud.ts", "browser", "es2020"));
    const build: LiveBuild = { out: this.out, binary: this.binary, runtime, script, project: this.out, name: "Preview" };
    this.session = new Session(build);
    await this.session.start(["--frames", "1000000", "--timeout", "3600", "--size", size]);
  }

  /** Saves a picture. Two pictures of one object are only comparable from the same place: name all of them in `around`, the
   *  unedited one first, or pass on the frame that the first picture returned. `turn` is in degrees, `lift` is how far up the camera stands. */
  async shoot(glb: Uint8Array, png: string, opts: { up?: number[]; frame?: number[]; turn?: number; lift?: number; around?: Uint8Array[]; dot?: number[] } = {}): Promise<number[]> {
    const file = this.asset(glb), around = opts.around?.map(x => this.asset(x));
    mkdirSync(dirname(resolve(png)), { recursive: true });
    const { frame } = await this.session!.do("show", { ...opts, file, around, out: resolve(png) });
    return frame;
  }

  private asset(glb: Uint8Array): string {
    const id = createHash("sha256").update(glb).digest("hex"), file = join(this.out, "_assets", id);
    if (!existsSync(file)) writeWhole(file, glb);
    return id;
  }

  async close() { this.session?.send({ t: "do", id: 0, act: "exit" }); await Promise.race([this.session?.exit, new Promise(r => setTimeout(r, 2000).unref())]); this.session?.stop(); }
}
